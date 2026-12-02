# Current Hub limitations

## DSH in separate homes may still block start

DSH running under the same Windows account in a different `DSH_HOME` can still be reported as a possible competing writer. The Hub blocks when it cannot prove the two storage roots are separate. It does not stop the other process. Verify the homes and process identities before taking any action.

## Native profile names

Changing a display name in Hub does not rename the profile on disk. The DSH CLI, native UI and Widgets archive labels continue to use the stable native ID.

## Outside product scope

A single-entry relay is not a Hub feature. Declare the addresses you have set up in your own network under Connections.
