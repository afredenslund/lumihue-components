# Adaptive sensor

The light learns how long you stay.

You walk in, and the room's scene comes on. After 15 minutes without activity it
turns off, but the last 5 minutes are dimmed as a warning. Move during the warning,
and your light comes back and waits 30 minutes next time, then 45, then 60.

<p>
<img width="400" src="images/counting-down.svg" alt="1. The room is quiet, and the bar fills. 10 of the 15 minutes are left.">
<img width="400" src="images/dimmed.svg" alt="2. The bar has reached the striped part, Extend. The light is dimmed, with 2 minutes left.">
<img width="400" src="images/stays-longer.svg" alt="3. Someone moved. The bar starts again, and the waiting time is now 30 minutes.">
<img width="400" src="images/gone-out.svg" alt="4. The 30 minutes have passed and the light is off. The last part, Undo, fills for 3 minutes.">
</p>

Quiet, dimmed, still there, gone. The cards are from LumiHue, the app this came from;
the component itself has no screen.

- **Too late?** For 3 minutes after it has gone out, any activity brings the same
  light back and makes the wait longer. Turning it on with a switch counts too.
- **Left for real?** After those minutes the next visit starts again at 15.
- **At night** the times are shorter: 3, 6, 9 and 12 minutes, with a scene of its own.
- **You decide.** Turn the light off with a switch, the app or your voice, and it
  stays off until a sensor sees new activity. Change colour or brightness as you like; it is
  not changed back while you are there.
- **Never on a guess.** If a sensor runs out of battery or loses contact, nothing is
  turned off until it has reported again.

## Settings

```json
{
  "component": "adaptive-sensor",
  "room": "Living room",
  "day": {
    "from": "06:30",
    "minutes": [15, 30, 45, 60],
    "warning": 5,
    "undo": 3,
    "scenes": [
      { "from": "06:30", "scene": "Morning" },
      { "from": "08:00", "scene": "Day" },
      { "from": "16:00", "scene": "Evening" }
    ]
  },
  "night": {
    "from": "23:30",
    "minutes": [3, 6, 9, 12],
    "warning": 1,
    "undo": 1,
    "scene": "Night"
  },
  "onlyWhenDark": { "belowLux": 40 }
}
```

| Setting | Meaning | If left out |
| --- | --- | --- |
| `room` | The room's name in the Hue app. All its Hue motion sensors are used together. | required |
| `day.scene` or `day.scenes` | One scene for the whole day, or 1 to 6 with start times. The first starts with the day. | required |
| `night.scene` | The scene at night. | required |
| `from` | When day and night begin. | 06:30 and 23:30 |
| `minutes` | The waiting times, 1 to 6 of them, each longer than the one before. | as above |
| `warning` | How many of those minutes are dimmed. | 5 and 1 |
| `undo` | How long activity still brings the light back after it went out. | 3 and 1 |
| `onlyWhenDark` | Turn on only below this light, or `false` for always. | 40 lux |
| `lightSensor` | Which sensor measures the light, by name, if there are several. | the first |

A visit keeps its pace. If you are there when the night begins, the evening's times
apply until you have left.

## Worth knowing

- If you turn the light off by hand and on again by hand, it stays on until a sensor
  has seen someone. Only then does the countdown begin.
- Someone sitting still looks like an empty room to a motion sensor. That is why it
  dims first: wave, and it stays longer.
- If you move a sensor or add a lamp to the room, install again. `status` tells you.
- Light that was turned on by hand is also turned off when the room is empty.

## How it works

The bridge runs a small state machine, kept in virtual sensors:

```mermaid
stateDiagram-v2
  [*] --> InUse: someone enters
  InUse --> CountingDown: quiet
  CountingDown --> InUse: activity
  CountingDown --> Dimmed: warning begins
  Dimmed --> InUse: activity, longer wait
  Dimmed --> Off: time is up
  Off --> InUse: activity, longer wait
  Off --> [*]: undo time is up, back to the shortest wait
  InUse --> Paused: turned off by hand
  Paused --> InUse: new activity
```

[rules.mjs](rules.mjs) turns the settings into rules and explains them one by one.
[read.mjs](read.mjs) recognises an installed room from the bridge alone and compares
every rule, which is how `status` knows that something has been changed.

| Sensors in the room | Rules | Virtual sensors |
| --- | --- | --- |
| 1 | 42 | 5 |
| 2 | 47 | 6 |
| 3 | 56 | 8 |

This is with three day scenes and four waiting times. `onlyWhenDark` adds two rules
and one virtual sensor.
