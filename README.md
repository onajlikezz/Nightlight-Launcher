# Nightlight Launcher

<p align="center">
  <strong>A lightweight Electron app to manage your Steam library, switch accounts, and launch games with custom configurations.</strong>
</p>

<p align="center">
  <img src="SCRS/NLGLV5.2.7.png" width="750" alt="Nightlight Launcher Screenshot">
</p>

---

## ✨ Features

*   **Steam Account Manager**: Quickly switch between Steam accounts. The launcher securely handles closing and restarting Steam with the selected credentials.
*   **Unified Game Library**: Automatically detects games from all your Steam libraries. You can also manually set game paths for undetected or non-Steam games.
*   **Custom Launch Options**: Launch games directly with custom arguments or through the standard Steam protocol. Supports `.exe`, `.bat`, and `.cmd` files.
*   **Bypass & Patch Manager**: Download, extract, and apply game modifications directly from the launcher with real-time progress tracking.
*   **Integrated Defender Exclusions**: Add game folders to Windows Defender exclusions with a single click (requires UAC confirmation) to prevent false positives from patches.
*   **Connection Fallback**: If the launcher can't connect to its services, a built-in offline page provides detailed troubleshooting steps for common DNS and firewall issues.

---

## 🚀 Getting Started

1.  **Download**: Grab the latest release from the [Releases](https://github.com/onajlikezz/Nightlight-Launcher/releases) page.
2.  **Get Access Key**: On first launch, you will be prompted to get an access key. Use the in-app window to obtain your key and activate the launcher.
3.  **Configure**: The launcher will attempt to auto-detect your Steam installation. If needed, you can manually set the path in the settings.
4.  **Launch**: Browse your games, log in to an account, apply a bypass, and launch your game.

---

## 🛠️ How It Works

The application is built with Electron and functions as a client for the Nightlight web service. Key functionalities are handled in the main process and securely exposed to the web-based UI.

*   **Steam Integration**: The launcher locates the Steam installation via registry keys and common paths. It can read `libraryfolders.vdf` to find all game libraries and uses the `steam-user` library to validate account credentials without storing them.
*   **Game Management**: Game locations are detected using Steam's `appmanifest_*.acf` files and by scanning library folders. User-defined paths are stored locally in the app's user data directory.
*   **Elevated Actions**: For tasks requiring administrator privileges, such as modifying Windows Defender exclusions, the app spawns an elevated PowerShell process to request UAC permission, ensuring a secure and transparent user experience.
*   **Patching**: The launcher downloads `.zip` archives from a given URL, extracts their contents into the specified game directory, and can handle password-protected archives.

---

## 💬 Community & Support

*   **Discord:** [Join the server for support and announcements](https://discord.gg/yXeWQ6arcq)
*   **Telegram:** `@kernellock`
