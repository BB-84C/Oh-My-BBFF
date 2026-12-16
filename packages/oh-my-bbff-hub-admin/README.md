# Oh-My-BBFF Hub Admin

Version 1.2.x requires DSH 0.3, starting with `0.3.0-rc.1`. Use Admin 0.1.2 with the Oh-My-BBFF 1.1.x maintenance line on DSH 0.2.2.

This removable bundle adds only DeepSeek Harness's native MCP client for the local Hub. Install it in the escape profile through Hub setup. It does not install Widgets, Memory, Team or Superpowers. It uses the dedicated `BBFF_HUB_ADMIN_V1` DSH credential and does not accept browser or paired-device sign-in.

If Hub is unavailable when the profile starts, the local DSH still starts. Once Hub is back, reload the bundle through native DSH or reopen the escape profile to reconnect. The client does not poll in the background for a missing Hub.

Stop and Restart still need a person to confirm via the local Hub. A management agent does not confirm on the person's behalf.

If this bundle prevents the escape profile from working, remove just this bundle with `dsh plugin --profile <escape> remove oh-my-bbff-hub-admin`. Your other profiles and session logs are not removed.
