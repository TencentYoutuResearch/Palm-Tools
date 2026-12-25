#!/bin/sh
# Prints the version name of the Kode mobile app.
#
# A release of Kode is a `vX.Y.Z` tag, and a desktop package takes its version
# from the tag that built it: the Release workflow runs
# deploy/stamp-desktop-version.mjs on every desktop manifest. A mobile package
# takes the same name. The newest release tag that the built commit contains
# says which release the package belongs to, so a build made after the tag
# belongs to that release until the next tag.
#
# pubspec.yaml has no part in the name. tool/build_number.sh numbers the build;
# android/app/build.gradle.kts and the last build phase of the Runner and the
# KodeWatch target read both scripts.
#
# The tags have to be in the checkout. A commit without a release tag stops the
# build here: a package must not carry a version that nobody released.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
if ! tag=$(git -C "$here/.." describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null); then
  echo "version_name.sh: no release tag (vX.Y.Z) is reachable from this commit; fetch the tags of the repository" >&2
  exit 1
fi
version=${tag#v}
# The versions that deploy/stamp-desktop-version.mjs stamps into a release.
if ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'; then
  echo "version_name.sh: '$tag' is not a release tag" >&2
  exit 1
fi

printf '%s\n' "$version"
