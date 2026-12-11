//! Shell-neutral services, event delivery and byte channels. Native windows are
//! deliberately not part of this interface.
use parking_lot::RwLock;
use serde::Serialize;
use serde_json::Value;
use std::{
    any::{Any, TypeId},
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

type EventSink = dyn Fn(Option<&str>, &str, Value) -> Result<(), String> + Send + Sync;
type StateMap = HashMap<TypeId, Arc<dyn Any + Send + Sync>>;

#[derive(Clone)]
pub struct AppHandle(Arc<HostInner>);

struct HostInner {
    services: RwLock<StateMap>,
    emit: Box<EventSink>,
    version: String,
    resource_dir: Option<PathBuf>,
    log_dir: PathBuf,
}

impl AppHandle {
    pub fn new(
        version: String,
        resource_dir: Option<PathBuf>,
        log_dir: PathBuf,
        emit: impl Fn(Option<&str>, &str, Value) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(HostInner {
            services: RwLock::new(HashMap::new()),
            emit: Box::new(emit),
            version,
            resource_dir,
            log_dir,
        }))
    }

    pub fn manage<T: Send + Sync + 'static>(&self, value: T) {
        let old = self
            .0
            .services
            .write()
            .insert(TypeId::of::<T>(), Arc::new(value));
        assert!(old.is_none(), "service already initialized");
    }

    pub fn try_state<T: Send + Sync + 'static>(&self) -> Option<State<T>> {
        self.0
            .services
            .read()
            .get(&TypeId::of::<T>())?
            .clone()
            .downcast::<T>()
            .ok()
            .map(State)
    }

    pub fn require<T: Send + Sync + 'static>(&self) -> Result<State<T>, String> {
        self.try_state::<T>()
            .ok_or_else(|| format!("service unavailable: {}", std::any::type_name::<T>()))
    }

    pub fn state<T: Send + Sync + 'static>(&self) -> State<T> {
        self.require().expect("initialized engine service")
    }

    pub fn emit(&self, event: &str, payload: impl Serialize) -> Result<(), String> {
        (self.0.emit)(
            None,
            event,
            serde_json::to_value(payload).map_err(|e| e.to_string())?,
        )
    }

    pub fn emit_to(
        &self,
        target: &str,
        event: &str,
        payload: impl Serialize,
    ) -> Result<(), String> {
        (self.0.emit)(
            Some(target),
            event,
            serde_json::to_value(payload).map_err(|e| e.to_string())?,
        )
    }

    pub fn version(&self) -> &str {
        &self.0.version
    }
    pub fn resource_dir(&self) -> Option<&Path> {
        self.0.resource_dir.as_deref()
    }
    pub fn log_dir(&self) -> &Path {
        &self.0.log_dir
    }
}

/// An owned reference to a service; does not hold the service registry lock.
pub struct State<T>(Arc<T>);
impl<T> State<T> {
    pub fn inner(&self) -> &T {
        &self.0
    }
}
impl<T> std::ops::Deref for State<T> {
    type Target = T;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// A typed point-to-point channel; the desktop adapter chooses its transport.
pub struct Channel<T>(Arc<dyn Fn(T) -> Result<(), String> + Send + Sync>);
impl<T> Clone for Channel<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}
impl<T> Channel<T> {
    pub fn new(send: impl Fn(T) -> Result<(), String> + Send + Sync + 'static) -> Self {
        Self(Arc::new(send))
    }
    pub fn send(&self, value: T) -> Result<(), String> {
        (self.0)(value)
    }
}
