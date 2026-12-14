// Finder's backgroundImageAlias contains an Alias Manager record.
#include <CoreServices/CoreServices.h>
#include <stdio.h>
#include <string.h>

static OSStatus file_ref(const char *path, FSRef *ref) {
    return FSPathMakeRef((const UInt8 *)path, ref, NULL);
}

int main(int argc, char **argv) {
    if (argc != 4 || (strcmp(argv[1], "create") && strcmp(argv[1], "verify"))) {
        fprintf(stderr, "Usage: dmg-alias create|verify VOLUME BACKGROUND\n");
        return 2;
    }

    FSRef root, target;
    OSStatus status = file_ref(argv[2], &root);
    if (!status) status = file_ref(argv[3], &target);
    if (status) goto fail;

    AliasHandle alias = NULL;
    if (!strcmp(argv[1], "create")) {
        status = FSNewAlias(&root, &target, &alias);
        if (status) goto fail;
        HLock((Handle)alias);
        size_t size = GetHandleSize((Handle)alias);
        if (fwrite(*alias, 1, size, stdout) != size || fflush(stdout)) status = ioErr;
    } else {
        // A generated alias fits comfortably inside one 4096-byte DS_Store page.
        unsigned char bytes[4096];
        size_t size = fread(bytes, 1, sizeof(bytes), stdin);
        if (size < 150 || size == sizeof(bytes) || ferror(stdin)) return 1;
        alias = (AliasHandle)NewHandle(size);
        if (!alias) return 1;
        memcpy(*alias, bytes, size);
        FSRef resolved;
        Boolean changed;
        status = FSResolveAliasWithMountFlags(&root, alias, &resolved, &changed, kResolveAliasFileNoUI);
        if (!status) status = FSCompareFSRefs(&target, &resolved);
    }
    DisposeHandle((Handle)alias);
    if (!status) return 0;

fail:
    fprintf(stderr, "DMG background alias operation failed (%d)\n", (int)status);
    return 1;
}
