// Platform summaries for the install presentation.
module.exports = [
  ['Android','Minimal Phone and touch phones share an ARM64 build. Build from source on a computer and connect the phone by USB.',[
    ['Check the toolchain','Install the SDK and NDK. Run make doctor.'],
    ['Authorize USB debugging','Run make run to build and install.'],
    ['Open in Normal mode','Berrry unpacks its bundled widgets.']]],
  ['iPhone / iPad','For iOS 16 or later, show developer setup. A device build needs a Mac, Xcode and signing.',[
    ['Prepare the Mac','Install Xcode and XcodeGen.'],
    ['Build for the device','Select your signing team in Xcode.'],
    ['Run on iPhone or iPad','Select the connected device and run.']]],
  ['Mac','Build the native app from the checkout. Keep the checkout in place because the app loads widgets from it.',[
    ['Prepare the Mac','Install the compiler tools and get the repo.'],
    ['Build Berrry.app','Run bash scripts/build-mac.sh locally.'],
    ['Open the app','Launch build/mac/Berrry.app.']]],
  ['Kindle','Use a computer for a compatible, already jailbroken Kindle. Check the model before offering the extension.',[
    ['Check prerequisites','KUAL and USBNetLite must be ready.'],
    ['Build the Kindle runner','Use the ARM build in hosts/kindle.'],
    ['Install over USBNet','Open the extension from KUAL.']]],
  ['PC / Raspberry Pi','For bare metal, try the image in QEMU first. Raspberry Pi 3 and 4 images have only been tested in emulation.',[
    ['Select the architecture','Choose x86, x86_64 or ARM64.'],
    ['Build a boot image','Match the board and firmware.'],
    ['Boot in QEMU','Leave the physical disk untouched.']]],
  ['Web','For Windows, Linux or another browser host, offer a web preview. The current demo runs from a local checkout.',[
    ['Prepare a computer','Get the repository and Node.js.'],
    ['Start the local server','Run node tools/web/serve.mjs.'],
    ['Open the demo','Visit 127.0.0.1:8080 in a browser.']]]
]
