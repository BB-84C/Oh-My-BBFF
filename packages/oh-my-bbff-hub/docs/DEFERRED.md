# Deferred Hub features

## Scope competing-writer checks to the resolved DSH home

The same Windows account can run DSH in an isolated `DSH_HOME`. Today those processes can be reported as competing writers for a different Hub home. On a fresh census, bind a candidate to its exact PID and creation time and resolve the home and profile storage root it can write. Observe bounded cwd, argv, or a known home marker in-process, with no extra subprocesses. Ignore a process only when that evidence proves its roots cannot overlap ours. Ambiguous, unreadable, or aliased roots stay fail-closed. Rehearse same-home and isolated-home instances side by side before relaxing the guard.

## Native profile names

Hub display labels do not rename profiles on disk. Native rename needs offline directory and receipt migration; DSH CLI, native UI and Widgets archive labels continue to show the stable native ID.

## Outside product scope

A single-entry relay is not a Hub product feature. Any owner-machine setup would be separate local configuration and is not planned now.
