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

- The plugin uses the modern MOVA state codes for every `mova.vacuum.*` robot. Only the S70 Roller has been tested on hardware. Older devices that assign different codes to station activities may report those activities incorrectly.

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

See the [changelog](https://github.com/diveflo/matterbridge-mova/blob/main/CHANGELOG.md) for release notes and configuration changes.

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
  "vacuumAndMopMode": "vac-mop",
  "refreshInterval": 120
}
```

### Options

| Option                 | Required | Default   | Description                                                                                    |
| ---------------------- | -------- | --------- | ---------------------------------------------------------------------------------------------- |
| `username`             | Yes      |           | MOVAhome account username.                                                                     |
| `password`             | Yes      |           | MOVAhome account password.                                                                     |
| `country`              | Yes      | `eu`      | MOVA region: `cn`, `eu`, `us`, `sg`, or `ru`.                                                  |
| `vacuumAndMopMode`     | No       | `vac-mop` | What Apple Home's Vacuum & Mop mode should do: `vac-mop` or `vac-then-mop`.                    |
| `refreshInterval`      | No       | `120`     | Idle polling interval in seconds when MQTT is unavailable. Values below 120 use 120 seconds.   |
| `diagnostics`          | No       | `false`   | Log selected MOVA readings, commands and Matter transitions at info level for troubleshooting. |
| `unregisterOnShutdown` | No       | `false`   | Unregister devices when the plugin shuts down. Mostly useful during development.               |

For **Mop Only**, the plugin skips the global suction setting. Room commands still require a suction value, so the plugin uses the robot's last reported level and falls back to Standard if none is available.
