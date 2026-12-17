# LumiHue components

Light that runs on your own Philips Hue Bridge. No server, no subscription, and
the computer you install from can be turned off afterwards.

You do not need to write code. Your AI asks the questions, and a small program
writes the rules.

| Component | What it does |
| --- | --- |
| [Adaptive sensor](components/adaptive-sensor/README.md) | The light learns how long you stay. It dims as a warning before it turns off, and if you are still there, it waits longer next time. |

![A card with a bar that fills while the room is quiet. The waiting time is 15 minutes: on for 10, dimmed for 5, and 3 more to undo.](components/adaptive-sensor/images/counting-down.svg)

The card is from LumiHue, the app this came from. The component has no screen of
its own: it runs on the bridge, and `status` tells you the same in words.

> **Status: early.** The adaptive sensor's rules have run in one home since
> October 2026. This installer has so far only been tested against a simulated
> bridge, not yet on a real one.

## Set it up with your AI

You need:

- a Hue Bridge and at least one Hue motion sensor, placed in a room in the Hue app
- a few scenes in that room, for example one for the day and one for the night
- an AI app on a computer at home. I use the Claude desktop app, in its Code tab.
  Desktop apps from other AIs can probably do it too, if they can run programs on
  your computer. A chat in the browser cannot reach your bridge.
- [Node.js](https://nodejs.org) 22 or newer

Then:

1. **Ask your AI.** Paste this:

   > Get https://github.com/afredenslund/lumihue-components, read AGENTS.md, and
   > help me set up the adaptive sensor.

2. **Press the button.** When it asks, press the round button on your bridge.
   The key stays on your computer, in the folder `.lumihue` in your home folder.
3. **Choose.** Tell it the room, the scenes and how long the light should wait.
   It suggests settings based on how the room works today.
4. **Read the plan.** It shows what will be added, what stops, and whether there
   is room on the bridge. Nothing has changed yet.
5. **Say yes.** Walk into the room and try it.

Changed your mind? Ask your AI to remove it. The bridge goes back to how it was.

## Set it up yourself

```bash
git clone https://github.com/afredenslund/lumihue-components
cd lumihue-components
node bin/lumihue.mjs connect
node bin/lumihue.mjs rooms
node bin/lumihue.mjs draft "Living room" > living-room.json
node bin/lumihue.mjs plan living-room.json
node bin/lumihue.mjs install living-room.json --yes
```

`status` shows how it is doing, and `remove "Living room" --yes` takes it off.

## What it does to your bridge

- It reads everything first and saves a copy on your computer.
- It only adds its own rules, virtual sensors, one saved light and a list of its
  parts. Everything is added switched off, checked, and then switched on.
- If something fails on the way, it takes its own parts away again.
- If the Hue app already has an automation for the room's motion sensor, that one
  is told to do nothing. The original is kept and put back when you remove this.
- It never changes your scenes, switches, other rooms or sensor settings.
- It talks to your bridge on your own network. The only thing it asks the internet
  is Hue's own lookup of your bridge's address, and only if you do not give one.

Keep the folder `.lumihue`. Without it the rules can still be removed, but the old
Hue automation has to be set up again in the app.

## Good to know

- A bridge has room for 250 rules. One room uses 40 to 50 with one or two sensors.
- The rules use the bridge's built-in rule engine. Hue
  [asks new apps not to use it](https://developers.meethue.com/develop/hue-api-v2/),
  as it will not be there forever. No date has been given.
- The first, round Hue Bridge is not supported.
- This project is not affiliated with Philips Hue or Signify.

## Work on it

```bash
npm test
```

There is nothing to install; the tests run against a bridge made of code in
[test/simulated-bridge.mjs](test/simulated-bridge.mjs), so no lights are touched.
A new component gets its own folder in `components/` with a README, and follows the
rules in [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE). Use it, change it and share it, as long as the license text stays with it.
