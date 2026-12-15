# Installing

## Windows

1. Download `chess-lab-setup-X.Y.Z.exe` from the [latest release](https://github.com/carldavis352/chess-lab/releases/latest).
2. Run it. The installer isn't code-signed, so SmartScreen may say "unknown publisher": choose **More info**, then **Run anyway**. To be sure of the file first, see [Checking a download](#checking-a-download).
3. Choose where the program goes, and then **where your games are kept**. Any folder works, including one that is synced or backed up, as long as it isn't inside the program's own folder.
4. Leave **Download Stockfish** ticked unless you already have it. It fetches the official build (about 80 MB) and checks it before using it.

It installs for you alone and needs no administrator. Node.js is included.

Chess Lab runs as a small icon in the notification area, next to the clock. Click it to open the app in your browser; right-click it to open the games folder, see the log or quit.

**Updating:** run the newer installer. It closes the running copy and keeps your games folder and settings.

**Removing:** use **Installed apps** in Windows Settings. Your games stay where they are, and so do your settings, in `%APPDATA%\Chess Lab`.

**Without questions:** `chess-lab-setup-X.Y.Z.exe /SILENT /DATADIR="D:\Chess"`

## Linux and macOS

You need [Node.js](https://nodejs.org) 24 or newer (tested on 24 and 26), and Stockfish:

```sh
sudo apt install stockfish    # Debian, Ubuntu
brew install stockfish        # macOS
```

Unpack the release and start it:

```sh
tar -xzf chess-lab-vX.Y.Z.tar.gz
cd chess-lab-vX.Y.Z
./start.sh
```

Open <http://127.0.0.1:8960> and choose a folder for your games. Press Ctrl+C in the terminal to stop.

**Updating:** unpack the new version beside the old one and start that. Your settings are outside the program's folder.

**Removing:** delete the folder. Settings are in `~/.config/chess-lab` (Linux) or `~/Library/Application Support/Chess Lab` (macOS).

## From source

```sh
git clone https://github.com/carldavis352/chess-lab.git
cd chess-lab
npm install
npm run build
npm start
```

## Checking a download

Each release has a `SHA256SUMS` file, and GitHub holds a signed record of the workflow run that built each file.

```sh
sha256sum --check --ignore-missing SHA256SUMS        # on a Mac: shasum -a 256 --check --ignore-missing SHA256SUMS
gh attestation verify chess-lab-setup-X.Y.Z.exe --repo carldavis352/chess-lab
```

In PowerShell, compare `(Get-FileHash .\chess-lab-setup-X.Y.Z.exe).Hash` with the line in `SHA256SUMS`.

## If something goes wrong

**"No chess engine found."** Install Stockfish (on Windows: `winget install Stockfish.Stockfish`), then restart Chess Lab. If it is somewhere unusual, give its path in the [settings file](settings.md#other-engines).

**The port is already in use.** Chess Lab is probably running already: open <http://127.0.0.1:8960>. If another program has that port, set another `port` in the [settings file](settings.md).

**The games list is empty after a restart.** The folder may be on a drive that isn't connected. The Settings page says if it can't be found.
