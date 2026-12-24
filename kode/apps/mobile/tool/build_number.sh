#!/bin/sh
# Prints the build number of the Kode mobile app.
#
# A build takes the Unix time of the moment it is packaged, so no two builds
# share a number and the number also says when a package was made. pubspec.yaml
# keeps `version: 0.1.0+1` for the version name; the build number comes from
# here, through android/app/build.gradle.kts and the Runner target's last build
# phase.
#
# KODE_MOBILE_BUILD_NUMBER pins the number instead, so that the iOS and the
# Android package of one release can carry the same value.
set -eu

build_number=${KODE_MOBILE_BUILD_NUMBER:-$(date +%s)}
build_number=$(printf '%s\n' "$build_number" | sed 's/^0*//')

# Ten digits keep the comparison below exact in every shell.
case $build_number in
  '' | *[!0-9]* | ???????????*)
    echo "build_number.sh: '$build_number' is not a build number" >&2
    exit 1
    ;;
esac
# Android stores versionCode in a signed 32-bit integer and Google Play stops
# below that. A larger number would make a package that cannot be installed or
# published, so the build stops here instead.
if [ "$build_number" -gt 2100000000 ]; then
  echo "build_number.sh: '$build_number' is above the Android limit of 2100000000" >&2
  exit 1
fi

printf '%s\n' "$build_number"
