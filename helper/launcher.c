// Doc Rephrase Helper.app launcher.
//
// Chrome starts this executable as the native messaging host. It runs the Python helper as a
// child process (stdin/stdout pass straight through) instead of exec'ing it, so this app bundle
// stays the "responsible" process for everything except `op` (see run-as-own.c).
//
// The install folder is found from this executable's own path:
//   <install folder>/Doc Rephrase Helper.app/Contents/MacOS/doc-rephrase-host
// so one prebuilt binary works for everyone (helper/bin holds copies for Macs without clang).
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>

extern char **environ;

int main(void) {
    char exe[PATH_MAX], real[PATH_MAX], app[PATH_MAX], python[PATH_MAX], script[PATH_MAX];
    uint32_t size = sizeof exe;
    if (_NSGetExecutablePath(exe, &size) != 0 || !realpath(exe, real)) {
        fprintf(stderr, "doc-rephrase-host: cannot find its own path\n");
        return 1;
    }
    strlcpy(app, real, sizeof app);
    for (int i = 0; i < 4; i++) strlcpy(app, dirname(app), sizeof app);  // MacOS, Contents, .app, install folder
    snprintf(python, sizeof python, "%s/venv/bin/python", app);
    snprintf(script, sizeof script, "%s/doc_rephrase_host.py", app);
    char *const argv[] = {python, "-I", script, NULL};
    pid_t pid;
    if (posix_spawn(&pid, python, NULL, NULL, argv, environ) != 0) {
        perror("doc-rephrase-host: cannot start the Python helper");
        return 1;
    }
    int status;
    while (waitpid(pid, &status, 0) < 0) {}
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
