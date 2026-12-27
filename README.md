# matterbridge-mova

A [Matterbridge](https://github.com/Luligu/matterbridge) plugin for MOVAhome robot vacuum cleaners.

The plugin exposes supported MOVA robots as Matter 1.4 Robotic Vacuum Cleaner devices, including start, pause, stop, return-to-dock, cleaning mode, battery status, and room selection where map room data is available.

## Features

- MOVAhome cloud login.
- Automatic discovery of MOVA robot vacuums.
- Matter RVC support for run mode, clean mode, suction variants, operational state, battery, and service areas.
- Room selection and per-room progress through the Matter Service Area cluster.
- Suction selection through exposed Matter clean modes where the controller supports them.
- Configurable behavior for Apple Home's combined Vacuum & Mop mode.
- Dynamic cloud command routing through each robot's `bindDomain`.
- MQTT status updates with cloud polling fallback.

## Room progress

Select one room in Apple Home and start cleaning. The plugin marks the room as operating once MOVA reports cleaning. If MOVA confirms a segment clean and has supplied no position, the plugin infers the current room from that single target. A reported position takes priority. The text and room indicators shown in Home depend on the controller.

An empty selection means unrestricted cleaning. For multi-room and whole-home jobs, the plugin reads the robot's position from live map updates and looks up the room on the saved map. It uses MOVA's completed and pending room lists when available. Moving through a doorway alone does not mark the previous room complete.

The S70 Roller can leave the last room pending on the map even after a successful cleanup. During the return trip, the plugin clears the active room and keeps the progress list. It listens for the room cleaning result (MQTT event `4.1`), which arrived about two seconds after charging started in our tests. A successful result completes the last active room only if it is the sole remaining eligible room. Blocked rooms are skipped. Interruptions, manual stops and failures keep completed rooms and mark unfinished rooms skipped.

The plugin matches the result by device and start time for up to ten minutes after the return begins. Starting a new job invalidates the previous one. If a matching result never arrives, unconfirmed rooms stay pending. Tracking uses existing MQTT messages and map downloads without additional cloud requests. Some models may omit position or task data, and delayed updates can cause Apple Home to lag behind the robot.

To check a two-room run, filter the log for `Room tracking` and `Room cleaning result`. For example, `current=2, completed=[3], pending=[2]` means room 3 is finished and the robot is in room 2. A `null` list means the update supplied no list. An empty list means the robot supplied a list with no room IDs. Repeated identical map updates appear only at debug level. The diagnostic lines omit coordinates and map images.

## Known Limitations

- Model support is intentionally broad (`mova.vacuum.*`) but has currently only been tested on a S70 Roller.

## Installation

Use Matterbridge **3.10.12 or later** for Service Area progress reporting.

You can get the plugin via the Matterbridge UI from npm:

```text
matterbridge-mova
```

You can also install it manually:

```bash
npm install -g matterbridge-mova
matterbridge -add matterbridge-mova
matterbridge -enable matterbridge-mova
```

Restart Matterbridge after installing or updating the plugin.

## Configuration

Matterbridge reads the plugin schema from `matterbridge-mova.schema.json`.

Example:

```json
{
  "name": "matterbridge-mova",
  "type": "DynamicPlatform",
  "username": "your-movahome-account",
  "password": "your-password",
  "country": "eu",
  "suctionLevel": "standard",
  "vacuumAndMopMode": "vac-mop",
  "refreshInterval": 120
}
```

### Options

| Option                 | Required | Default    | Description                                                                                                                            |
| ---------------------- | -------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `username`             | Yes      |            | MOVAhome account username.                                                                                                             |
| `password`             | Yes      |            | MOVAhome account password.                                                                                                             |
| `country`              | Yes      | `eu`       | MOVA region: `cn`, `eu`, `us`, `sg`, or `ru`.                                                                                          |
| `suctionLevel`         | No       | `standard` | Fallback suction used when a Matter clean-mode selection does not include a suction variant: `quiet`, `standard`, `intense`, or `max`. |
| `vacuumAndMopMode`     | No       | `vac-mop`  | What Apple Home's Vacuum & Mop mode should do: `vac-mop` or `vac-then-mop`.                                                            |
| `refreshInterval`      | No       | `120`      | Idle polling interval in seconds when MQTT is unavailable. Values below 120 use 120 seconds.                                           |
| `unregisterOnShutdown` | No       | `false`    | Unregister devices when the plugin shuts down. Mostly useful during development.                                                       |

### Status updates

Each vacuum receives live updates over MQTT. While subscribed, the plugin checks the cloud every 15 minutes, even during cleaning. After a successful vacuum command from Matter, it also requests an immediate status update.

If MQTT disconnects or the broker rejects all status subscriptions, the plugin polls every 15 seconds during active tasks (including washing and drying) and uses `refreshInterval` while idle. It returns to 15-minute checks when the subscription recovers.
