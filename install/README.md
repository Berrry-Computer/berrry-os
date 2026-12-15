# Get Berrry OS

Choose the device where you want to run Berrry, or give the prompt below to a coding agent for a custom setup.

## Set up your device

| Device | What you'll need |
| --- | --- |
| [Android or Minimal Phone](https://github.com/Berrry-Computer/berrry-os#build-for-the-phone) | A computer with the Android SDK and NDK, a USB cable and an ARM64 phone |
| [iPhone or iPad](https://github.com/Berrry-Computer/berrry-os#build-for-ipad--iphone) | A Mac with Xcode, XcodeGen and a signing team |
| [Mac](https://github.com/Berrry-Computer/berrry-os#run-on-the-mac) | Apple compiler tools and a local checkout |
| [Kindle](https://github.com/Berrry-Computer/berrry-os#build-for-the-kindle) | A supported, already jailbroken Kindle with KUAL and USBNetLite |
| [PC or Raspberry Pi](https://github.com/Berrry-Computer/berrry-os#boot-on-a-pc-with-no-os) | A matching boot image. Try QEMU first. Pi builds have only been tested in emulation. |
| [Web preview](https://github.com/Berrry-Computer/berrry-os#in-the-browser) | A local checkout, Node.js and a browser. This is also the starting point for Windows and Linux. |

## Custom install with an agent

Copy this into a coding agent on your computer. You can add a goal, such as opening a calendar on startup.

```text
Help me set up Berrry OS using https://github.com/Berrry-Computer/berrry-os/tree/main/install
Ask which device I want to use and what to customize. Check the prerequisites, show me a plan and ask before making changes. Verify that Berrry opens.
```

## For agents

1. Confirm the destination, desired apps and customizations. The device that opened this page may be different from the target.
2. Read the matching build section above and the [project security notes](https://github.com/Berrry-Computer/berrry-os#security-honestly). Check hardware, tools, signing and existing data before suggesting commands.
3. Explain what will change and get approval before installing, writing to a device or changing defaults. Preserve existing data. Use an emulator for bare metal unless the user explicitly selects physical media.
4. Follow the target guide. The bootstrap release contains optional terminal tools. It cannot install Berrry by itself. Verify checksums for published downloads.
5. Launch Berrry, verify the requested apps or customization, and report what you actually tested.
