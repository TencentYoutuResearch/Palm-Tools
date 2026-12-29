//! SQLite commits can originate in a different process. Durable revisions
//! identify directory commits, and native filesystem events wake the SSE feed.
use std::{
    convert::Infallible,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
};
use futures_util::{stream, Stream};
use rusqlite::{Connection, OpenFlags};

use super::{
    api::{admin, Error},
    Hub,
};

pub(crate) fn install(db: &Connection, tables: &[(&str, &str)]) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS directory_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
        INSERT OR IGNORE INTO directory_revision VALUES (1, 0);")?;
    for (table, update_condition) in tables {
        for (action, condition) in [
            ("INSERT", ""),
            ("DELETE", ""),
            ("UPDATE", *update_condition),
        ] {
            db.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS directory_{table}_{action}
                AFTER {action} ON {table} {condition} BEGIN
                UPDATE directory_revision SET revision = revision + 1 WHERE id = 1;
                END;"
            ))?;
        }
    }
    Ok(())
}

fn revision(path: &Path) -> Option<i64> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .ok()?
        .query_row(
            "SELECT revision FROM directory_revision WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .ok()
}

fn database_files(paths: &[PathBuf]) -> Vec<PathBuf> {
    paths
        .iter()
        .flat_map(|path| {
            let mut wal = path.as_os_str().to_os_string();
            wal.push("-wal");
            [path.clone(), PathBuf::from(wal)]
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::*;
    use notify::{RecursiveMode, Watcher};
    use tokio::sync::Notify;

    pub(super) struct DirectoryWatch {
        wake: Arc<Notify>,
        _watcher: notify::RecommendedWatcher,
    }

    impl DirectoryWatch {
        pub(super) fn new(parent: &Path, files: Vec<PathBuf>) -> notify::Result<Self> {
            let wake = Arc::new(Notify::new());
            let signal = wake.clone();
            let mut watcher = notify::recommended_watcher(
                move |event: notify::Result<notify::Event>| match event {
                    Ok(event)
                        if !event.kind.is_access()
                            && (event.need_rescan()
                                || event.paths.iter().any(|path| files.contains(path))) =>
                    {
                        signal.notify_one()
                    }
                    Err(_) => signal.notify_one(),
                    _ => {}
                },
            )?;
            watcher.watch(parent, RecursiveMode::NonRecursive)?;
            Ok(Self {
                wake,
                _watcher: watcher,
            })
        }

        pub(super) async fn changed(&mut self) -> std::io::Result<()> {
            self.wake.notified().await;
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use kqueue::{EventFilter, FilterFlag, Ident, Watcher};
    use std::{
        fs::File,
        io,
        os::{
            fd::AsRawFd,
            unix::{fs::MetadataExt, net::UnixStream},
        },
    };
    use tokio::sync::watch;

    pub(super) struct DirectoryWatch {
        events: watch::Receiver<()>,
        _cancel: UnixStream,
    }

    impl DirectoryWatch {
        pub(super) fn new(parent: &Path, files: Vec<PathBuf>) -> io::Result<Self> {
            let parent = File::open(parent)?;
            let (cancel, stop) = UnixStream::pair()?;
            let mut watcher = Watcher::new()?;
            watcher.add_file(&parent, EventFilter::EVFILT_VNODE, FilterFlag::NOTE_WRITE)?;
            watcher.add_fd(
                stop.as_raw_fd(),
                EventFilter::EVFILT_READ,
                FilterFlag::empty(),
            )?;
            watcher.watch()?;
            let mut files: Vec<_> = files.into_iter().map(|path| (path, None)).collect();
            rearm(&mut watcher, &mut files)?;
            let (send, events) = watch::channel(());

            // FSEvents can delay writes to WAL files held open by SQLite. kqueue
            // wakes immediately on descriptor writes. Closing the socket wakes
            // this thread and releases the watches when the SSE response drops.
            std::thread::Builder::new()
                .name("kode-directory-watch".into())
                .spawn(move || {
                    let _parent = parent;
                    while let Some(event) = watcher.poll_forever(None) {
                        if event.ident == Ident::Fd(stop.as_raw_fd()) {
                            break;
                        }
                        if rearm(&mut watcher, &mut files).is_err() || send.send(()).is_err() {
                            break;
                        }
                    }
                })?;
            Ok(Self {
                events,
                _cancel: cancel,
            })
        }

        pub(super) async fn changed(&mut self) -> io::Result<()> {
            self.events.changed().await.map_err(io::Error::other)
        }
    }

    fn rearm(watcher: &mut Watcher, files: &mut [(PathBuf, Option<File>)]) -> io::Result<()> {
        let mut added = false;
        for (path, current) in files {
            let next = std::fs::metadata(&*path);
            let old = current.as_ref().and_then(|file| file.metadata().ok());
            if let (Ok(next), Some(old)) = (&next, old) {
                if (next.dev(), next.ino()) == (old.dev(), old.ino()) {
                    continue;
                }
            }
            if let Some(file) = current.take() {
                let _ = watcher.remove_file(&file, EventFilter::EVFILT_VNODE);
            }
            match File::open(path) {
                Ok(file) => {
                    watcher.add_file(
                        &file,
                        EventFilter::EVFILT_VNODE,
                        FilterFlag::NOTE_WRITE
                            | FilterFlag::NOTE_EXTEND
                            | FilterFlag::NOTE_DELETE
                            | FilterFlag::NOTE_RENAME,
                    )?;
                    *current = Some(file);
                    added = true;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if added {
            watcher.watch()?;
        }
        Ok(())
    }
}

pub(super) async fn feed(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Error> {
    admin(&hub, &headers)?;
    let database = std::fs::canonicalize(&hub.config.database)
        .map_err(|error| Error(StatusCode::SERVICE_UNAVAILABLE, error.to_string()))?;
    let paths = [database.clone(), database.with_extension("runtime.sqlite")];
    let parent = database.parent().expect("canonical database has a parent");
    let watcher = platform::DirectoryWatch::new(parent, database_files(&paths))
        .map_err(|error| Error(StatusCode::SERVICE_UNAVAILABLE, error.to_string()))?;
    let frames = stream::unfold(
        (paths, watcher, None, 0_u64),
        |(paths, mut watcher, previous, mut sequence)| async move {
            loop {
                if previous.is_some() {
                    watcher.changed().await.ok()?;
                    tokio::time::sleep(Duration::from_millis(60)).await;
                }
                let read_paths = paths.clone();
                let current = tokio::task::spawn_blocking(move || {
                    read_paths.each_ref().map(|path| revision(path))
                })
                .await
                .ok()?;
                if previous == Some(current) {
                    continue;
                }
                let runtime_only = previous.is_some_and(|prior: [Option<i64>; 2]| prior[0] == current[0]);
                sequence += 1;
                let event = Event::default()
                    .event("directory_changed")
                    .id(if runtime_only { "runtime" } else { "directory" })
                    .data(sequence.to_string());
                return Some((Ok(event), (paths, watcher, Some(current), sequence)));
            }
        },
    );
    Ok(Sse::new(frames).keep_alive(KeepAlive::default()))
}
