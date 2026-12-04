fastlane documentation
----

# Installation

Make sure you have the latest version of the Xcode command line tools installed:

```sh
xcode-select --install
```

For _fastlane_ installation instructions, see [Installing _fastlane_](https://docs.fastlane.tools/#installing-fastlane)

# Available Actions

## iOS

### ios carplay_profile

```sh
[bundle exec] fastlane ios carplay_profile
```

Download a Development profile that grants the CarPlay entitlement

Used to sign the simulator build for the CarPlay Simulator (see scripts/install-carplay-simulator.sh).

### ios verify_release_artifact

```sh
[bundle exec] fastlane ios verify_release_artifact
```

Verify the exported IPA carries the privacy manifest, entitlements and Info.plist a submission needs

### ios beta

```sh
[bundle exec] fastlane ios beta
```

Build and upload a new beta build to TestFlight

### ios verify_listing

```sh
[bundle exec] fastlane ios verify_listing
```

Build and upload for App Store release (manual review submission)

Check listing metadata limits, screenshot slots and listing URLs

### ios release

```sh
[bundle exec] fastlane ios release
```



### ios validate

```sh
[bundle exec] fastlane ios validate
```

Validate project without building

----

This README.md is auto-generated and will be re-generated every time [_fastlane_](https://fastlane.tools) is run.

More information about _fastlane_ can be found on [fastlane.tools](https://fastlane.tools).

The documentation of _fastlane_ can be found on [docs.fastlane.tools](https://docs.fastlane.tools).
