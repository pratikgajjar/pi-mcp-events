# Records a real pi session receiving two MCP events and retrieving a large payload by path.
# Prerequisites are VHS, ttyd, ffmpeg, JetBrains Mono, and npm ci for node_modules/.bin/pi.
# The model replies come from the local scripted fixture.
# Run from the repo root with vhs assets/demo.tape.

Output "assets/demo.gif"
Output "assets/demo.mp4"

Set Shell "bash"
Set Columns 140
Set Rows 38
Set FontFamily "JetBrains Mono"
Set FontSize 15
Set Padding 14
Set Theme "GitHub Dark"
Set Framerate 25
Set TypingSpeed 30ms
Set WaitTimeout 30s

Hide
Type "assets/demo-launch.sh"
Enter
Sleep 4s
Show
Sleep 1s

Type "Subscribe to deploy.finished and run.finished on server ci and report each result in one line."
Sleep 400ms
Enter

Wait+Screen /MCP event ci · deploy\.finished/
Sleep 1200ms
Ctrl+O
Sleep 2500ms

Wait+Screen /mcp_events_get/
Sleep 500ms
Wait+Screen /CI run-418 failed/
Sleep 3s

Hide
Ctrl+D
Sleep 500ms
