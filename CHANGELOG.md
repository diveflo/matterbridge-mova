# Changelog

## Unreleased

### Fixed

- Starting **Mop Only** from Matter no longer writes the robot's global suction setting. For selected rooms, the plugin fills the required suction field with the last level the robot reported. It uses Standard if no reading is available.
- Production builds now clear old output so packages exclude files left over from earlier builds.

### Removed

- Removed the `suctionLevel` plugin option. You can delete it from existing configurations. The plugin ignores any saved value and defaults to Vacuum Standard until the first status report. You can still select suction in Matter for **Vacuum** and **Vacuum & Mop**.

## [2.0.0](https://github.com/diveflo/matterbridge-mova/releases/tag/v2.0.0) — 2026-12-30

### Added

- Matter now reports mop washing and dust bin emptying. During drying, the robot reports charging or docked.
- The optional `diagnostics` setting logs robot readings, commands and Matter state changes for troubleshooting.

### Fixed

- Room progress now survives trips to the dock for mop washing. When a job ends, the plugin uses MOVA cleaning results to finalize room progress.
- Jobs started in MOVAhome now follow the robot's live map even if Apple Home still has rooms selected from an earlier job.
- The plugin now checks command acknowledgements, discards outdated status responses and refreshes the robot's status after reconnecting to MQTT.

## [1.0.10](https://github.com/diveflo/matterbridge-mova/releases/tag/v1.0.10) — 2026-12-25

- Added active room and completion tracking through Matter Service Area using live MOVA maps.
- Reduced cloud polling while MQTT is connected.

## Earlier releases

- **1.0.7–1.0.9** improved cloud request handling, command validation and shutdown, and updated dependencies.
- **1.0.1–1.0.6** introduced suction selection through Matter cleaning modes and improved robot state reporting.
- **0.1.x** introduced the plugin and its npm package.
