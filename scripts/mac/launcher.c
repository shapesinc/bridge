// shapesSI Bridge app launcher (the bundle's main executable).
//
// Finder, Spotlight and launchd all start this tiny signed program. It runs the
// native controls on an ordinary app launch; explicit CLI arguments are
// forwarded to Node (launchd passes `daemon`). The runtime stays a child process, so
// macOS attributes every permission prompt to this app: its name and icon.
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static pid_t child = 0;

// A stop request goes to the runtime first; if it has not exited within the
// grace period it is killed, so a restart never leaves an orphaned runtime.
static void escalate(int sig) {
  (void)sig;
  if (child > 0) kill(child, SIGKILL);
}

static void forward(int sig) {
  if (child > 0) kill(child, sig);
  if (sig == SIGTERM || sig == SIGINT || sig == SIGHUP) { signal(SIGALRM, escalate); alarm(10); }
}

int main(int argc, char **argv) {
  char executable[PATH_MAX];
  uint32_t size = sizeof(executable);
  if (_NSGetExecutablePath(executable, &size) != 0) return 70;
  char resolved[PATH_MAX];
  if (!realpath(executable, resolved)) return 70;
  // Native helpers share the installed launcher name, even on older builds.
  const char *name = strrchr(resolved, '/');
  if (!name || !name[1]) return 70;
  char launcher[PATH_MAX];
  if (strlcpy(launcher, name + 1, sizeof(launcher)) >= sizeof(launcher)) return 70;
  char *dir = dirname(resolved);
  int explicit_controls = argc > 1 && strcmp(argv[1], "desktop-ui") == 0;
  int app_launch = argc == 1 || (argc == 2 && strncmp(argv[1], "-psn", 4) == 0);
  if (explicit_controls || app_launch) {
    char controls[PATH_MAX];
    if (snprintf(controls, sizeof(controls), "%s/%s Controls", dir, launcher) >= (int)sizeof(controls)) return 70;
    // Launch Services drops custom arguments from sandboxed Catalyst callers.
    // A shipped GUI bundle must therefore open its controls without arguments.
    // Older locally assembled bundles without Controls retain their CLI default.
    if (explicit_controls || access(controls, X_OK) == 0) {
      char *control_args[] = { controls, NULL };
      execv(controls, control_args);
      perror("shapesSI Bridge: could not open computer connection controls");
      return 72;
    }
  }
  char node[PATH_MAX], cli[PATH_MAX];
  if (snprintf(node, sizeof(node), "%s/%s Runtime", dir, launcher) >= (int)sizeof(node)) return 70;
  snprintf(cli, sizeof(cli), "%s/../Resources/runtime/bin/cli.js", dir);

  // Older local control scripts pass the CLI path themselves; drop it so the
  // same bundle works for them. Finder may pass a legacy -psn argument.
  int first = 1;
  if (first < argc) {
    size_t length = strlen(argv[first]);
    if (length >= 6 && strcmp(argv[first] + length - 6, "cli.js") == 0) first++;
  }
  if (first < argc && strncmp(argv[first], "-psn", 4) == 0) first++;
  int forwarded = argc - first;
  char **args = calloc((size_t)forwarded + 4, sizeof(char *));
  if (!args) return 71;
  args[0] = node;
  args[1] = cli;
  if (forwarded > 0) memcpy(args + 2, argv + first, (size_t)forwarded * sizeof(char *));
  else args[2] = "open";

  signal(SIGTERM, forward);
  signal(SIGINT, forward);
  signal(SIGHUP, forward);
  if (posix_spawn(&child, node, NULL, NULL, args, environ) != 0) {
    perror("shapesSI Bridge: could not start its runtime");
    return 72;
  }
  int status = 0;
  while (waitpid(child, &status, 0) < 0) { /* interrupted by a forwarded signal */ }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) { signal(WTERMSIG(status), SIG_DFL); raise(WTERMSIG(status)); }
  return 1;
}
