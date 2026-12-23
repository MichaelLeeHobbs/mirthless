# A message that holds the end bytes of its MLLP frame is an ERROR

A TCP/MLLP destination no longer sends a message that holds 0x1C 0x0D (or the channel's own `frameEnd`) before its end (D-690). It was sent before, and the partner took only a part of it. Look for destinations with errors that say "holds the bytes that end a frame", and take the bytes out in the preprocessor.
