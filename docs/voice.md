# Talking to Serra

The Mac app has a voice bubble. Press **⌥Space** anywhere, or choose **Talk to Serra** in the menubar, and say what
you want. If another app already uses ⌥Space, the bubble takes **⌃⌥Space** instead.

- **A new job:** say what you want done. To start a new job while you are following up on another, begin with
  "New job…".
- **A follow-up:** for ten minutes after you talk to a job, your next words go to that job. The line under what you said
  shows where they will go. Click it to pick another job.
- **Before it sends:** a ring closes around the orb for two seconds. Press the shortcut again, or click the pencil, to
  edit the words. Click the arrow to send now.
- **The answer:** Serra reads the first sentences of the reply aloud and shows them as it speaks. It never reads code,
  file paths or links. The full reply is in Jobs (click **Open**).
- **Questions and approvals:** when a job needs your OK, the bubble shows the question with its buttons. You answer
  by clicking, never by voice. A T3 or Orca job sends you to T3 or Orca.
- **Status:** ask "What needs me?" or "What's running?".
- **About Serra:** ask "Who are you?" or "What can you do?". Serra answers straight away, using the bot's and your
  name from the profile, and starts no job.
- **Typing:** click the keyboard to type instead. Esc closes the bubble.

Everything you say is turned into text on your Mac by Apple's speech recognition. No audio leaves the Mac, and none is
saved. The first time, macOS asks for permission to use the microphone. Voice needs macOS 26. On older systems, the
bubble takes typed messages only.

Serra speaks with the best system voice installed. The built-in compact voices sound robotic. For a natural voice, open
System Settings › Accessibility › Read & Speak (called Spoken Content before macOS 26), click ⓘ next to System voice,
and under English download a **Premium** voice (such as Zoe or Ava) or an **Enhanced** one. Eloquence and novelty voices
sound robotic, and Siri voices can't be used by other apps. Serra picks the new voice up as soon as it is downloaded, with
no restart, and **Settings › Voice** lists it when you come back to the window. To choose a specific voice, set `SERRA_VOICE` to its full name as listed, such as `SERRA_VOICE="Zoe (Premium)"`.

**Settings › Voice** changes the shortcut (click **Change** and press the new one; Serra says if another app has it)
and picks the voice, with **Preview** to hear it first. Both apply straight away. A shortcut another app takes later
falls back to ⌥Space or ⌃⌥Space, so the bubble can always be called.

When a job finishes without writing anything, the bubble shows that and stays silent. Serra names a job by your request
without its greeting ("Hey, I want you to…"), and doesn't name the job you're talking to at all.

## Trying it without real jobs

`SERRA_VOICE_DEMO=1 pnpm app:dev` runs the bubble against simulated jobs: nothing reaches a worker or a repository. A
demo job replies a few seconds later. If the request mentions push, deploy, merge, delete, release or publish, the job
asks for permission first. `SERRA_VOICE_FILE=/path/to/recording.aiff` uses a recording instead of the microphone.
