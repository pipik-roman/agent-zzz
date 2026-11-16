Output docs/assets/agent-zzz-demo.gif

Set Shell "cmd"
Set FontSize 15
Set FontFamily "Consolas"
Set Width 900
Set Height 480
Set Padding 18
Set Theme "Catppuccin Mocha"
Set TypingSpeed 40ms

# Set clean prompt and clear screen silently
Hide
Type "prompt $g "
Enter
Type "cls"
Enter
Sleep 300ms
Show

# 1. Audit active agent sessions & OS sleep states
Type "agent-zzz --check"
Enter
Sleep 3200ms

# 2. Preview wait countdown and native CLR suspend
Type "agent-zzz --dry-run -d 5"
Enter
Sleep 4500ms
