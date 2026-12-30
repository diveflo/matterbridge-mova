# matterbridge-mova

A [Matterbridge](https://github.com/Luligu/matterbridge) plugin for MOVAhome robot vacuum cleaners.

The plugin exposes supported MOVA robots as Matter 1.4 Robotic Vacuum Cleaner devices, including start, pause, stop, return-to-dock, cleaning mode, battery status, and room selection where map room data is available.

## Features

- MOVAhome cloud login.
- Automatic discovery of MOVA robot vacuums.
- Matter RVC support for run mode, clean mode, suction variants, operational state, battery, and service areas.
- Room selection and per-room progress through the Matter Service Area cluster.
- For room cleans started in MOVAhome, Matter shows the tasks reported by the live map. When the robot heads home, the plugin restores the previous Matter selection unless you chose new rooms during the clean.
- Suction selection through exposed Matter clean modes where the controller supports them.
- Configurable behavior for Apple Home's combined Vacuum & Mop mode.
- Dynamic cloud command routing through each robot's `bindDomain`.
- MQTT status updates with cloud polling fallback.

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
| `diagnostics`          | No       | `false`    | Log selected MOVA readings, commands and Matter transitions at info level for troubleshooting.                                         |
| `unregisterOnShutdown` | No       | `false`    | Unregister devices when the plugin shuts down. Mostly useful during development.                                                       |

### Status updates

Each vacuum receives live updates over MQTT. While subscribed, the plugin checks the cloud every 15 minutes, even during cleaning. After a Matter cleaning or docking command, it requests a fresh status even if the command reply was lost. The plugin retries transient read failures within a 15-second deadline. It never automatically repeats a robot action or a settings change.

After an accepted Start, the plugin allows up to 15 seconds for MOVA to confirm cleaning. During that window an old dock report cannot trigger a second Start or prevent Stop. If confirmation is still missing, the plugin requests one more status at the deadline. A confirmed pause or temporary station visit preserves the cleaning cycle and room progress.

If MQTT disconnects or the broker rejects all status subscriptions, the plugin polls every 15 seconds during active tasks (including washing and drying) and uses `refreshInterval` while idle. On the S70 Roller (`mova.vacuum.r5769a`), polling uses both state and activity to distinguish room cleaning and returning from sleeping at the dock. When the subscription recovers, the plugin requests one fresh status and then resumes 15-minute checks. A pending command refresh shares that read.

### Capturing a cleaning trace

Enable `diagnostics` in the plugin settings, save and restart Matterbridge. At info level, filter the logs for `MOVA-DIAG`. Keep the initial docked snapshot and the trace through the final return. Disable diagnostics and restart after the experiment.

For a robot configured to wash between rooms, start a two-room mop job in MOVAhome. Note when the robot washes between rooms, when it resumes and when the final wash starts. Record what MOVAhome and Apple Home show at those points. Keep logging for two minutes after docking to catch delayed cleaning results.

Each robot has a temporary number such as `#1` and its own elapsed time. The trace shows the first readings and subsequent changes. Commands and completion events are always recorded. Example lines from a simulated run follow.

```text
[MOVA-DIAG] #1 +3.794s MQTT 2.1=1 4.1=18 4.7=3
[MOVA-DIAG] #1 +3.805s MATTER run=Cleaning op=Running
[MOVA-DIAG] #1 +8.200s MAP current=11 completed=[] pending=[11,12]
```

- `POLL`, `MQTT` and `MQTT-RESULT` show selected properties before the plugin merges cached values. A property address is `service.property`. A value indicates a successful read or an MQTT update without a result code. `error(-1)` preserves a device error code. `missing`, `no-code` and `invalid` distinguish absent poll fields, absent poll result codes and unsupported value types.
- `LINK` tracks MQTT availability. `CMD`, `ACK` and `FAILED` describe cleaning commands sent by the bridge. Jobs started in MOVAhome appear through device reports.
- `MAP` shows decoded room IDs. `MATTER` shows published attributes, including progress as `room ID:status` (0 pending, 1 operating, 2 skipped, 3 completed). `COMPLETE` records Matter completion and timing. `RESULT` shows whether a MOVA room cleaning record was applied.

Diagnostics adds six properties to the existing status request (`4.35`, `4.41`, `4.58`, `4.63`, `4.64`, `28.1`). Polling frequency stays the same. A change that the robot never pushes may only appear at the next poll.

Share only the lines tagged `[MOVA-DIAG]`. They contain room IDs and activity timing. The diagnostic messages omit account and device identifiers, names, credentials, raw maps, coordinates, storage paths and payload text. Other Matterbridge logs may include identifying information.
