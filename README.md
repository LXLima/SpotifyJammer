# SpotifyJammer

Listen to Spotify with a friend as if you were sharing one pair of speakers.

You each use your own Spotify account, and the Spotify desktop app plays the music in the background.
Search, queue, playlists, lyrics and your own volume are all in SpotifyJammer. Press pause, play, skip
or seek on either side and it happens on both, usually within a few hundredths of a second.

**[Download for Windows](https://github.com/LXLima/SpotifyJammer/releases/latest)** · free · no account · no server in the middle

![Two friends listening to the same song, with the shared queue on the right](docs/together.png)

*The songs, covers and people in these pictures are made up.*

## What it does

- **Stays in step.** The line between the two faces is live: one strand each, lying on top of each other when you hear the same moment, and drifting apart when you don't.
- **Works from both sides.** Use the buttons in Spotify or the ones in this app. Whoever picks a song or playlist leads, and the other hears that queue. Each of you has your own volume: nobody can turn the other one up.
- **Reactions.** Point at the line between your faces, or press **1** to **6**, and an emoji floats up on both screens. Send the same one together and it bursts.
- **One queue for both.** Add, drag, reorder and remove songs together. The same song twice is told apart, and adding a repeat asks first.
- **Search.** Press **Ctrl+F**, type a song, press **Enter**, and it is in the queue. Works just as well when you listen alone.
- **Your friend's playlists.** Browse them, play from them, and copy one to your own Spotify.
- **Lyrics** that follow the song. Click a line to jump to it.
- **Survives bad internet.** If the connection drops, the music carries on for both of you and the session picks itself up when it returns. Nobody has to press Join again.
- **Runs in the background.** Close the window and the session carries on. The app waits by the clock and tells you when a friend wants to listen together.
- **Keeps itself up to date.**

![Lyrics following the song](docs/lyrics.png)

There is snow until the end of February. It gathers on the album cover and slides off when the song
changes. You can turn it off in Settings.

![The winter theme, with a friend's playlist open](docs/winter.png)

## Getting started

You both need Windows and the Spotify desktop app, signed in.

1. Download `SpotifyJammer-Setup` from the [latest release](https://github.com/LXLima/SpotifyJammer/releases/latest) and run it. It is not code-signed, so Windows may warn you about an unknown publisher. If Windows Firewall asks, allow it.
2. If the app asks, press **Reopen Spotify**. Spotify restarts in a way that lets SpotifyJammer control it.
3. One of you presses **Copy my code** and sends it to the other, who pastes it under **Add a friend**. The first person presses **Accept**. You only do this once.
4. Press **Listen together**. Your friend presses **Join**.

Bluetooth headphones play late. If you hear things after your friend does, move
**Settings > Headphone delay** to the right.

## How it works

No music travels between you. Each Spotify streams the song by itself, and the two apps only tell
each other *which song, at what position, since when*.

1. **Finding each other.** Every install has its own key pair, and a friend code is the public half plus an invite. The apps look each other up on the public [HyperDHT](https://github.com/holepunchto/hyperdht) network, much like torrents find peers, and connect directly through both routers. The connection is end-to-end encrypted.
2. **Agreeing on the time.** Two PC clocks are never equal, so the apps keep measuring the difference between them.
3. **Staying together.** Both follow one shared timeline. The app learns how slowly your Spotify reacts to commands and allows for it, then makes small corrections, less and less often.

Spotify is controlled through the debugging port that is built into its desktop app. Its files are not
changed.

## Privacy, and what to know first

- The connection is direct, so friends, and anyone who connects with your friend code, can see your IP address. Only share the code with people you trust.
- Accepted friends can browse and copy your playlists, including private ones and Liked songs. Turn this off in Settings.
- While Spotify runs with its control port on, other programs on your PC could control it and read what its window can. The port is not reachable from the network.
- Lyrics come from your own Spotify. They are not saved or sent to your friend.
- Joining replaces your own Spotify queue. It is put back when you leave.
- There is no tracking. Apart from your friends and the lookup network, the app only contacts GitHub, for updates, and Spotify's image servers, for covers.

## If something is off

| | |
|---|---|
| **"Reopen Spotify" appears** | Spotify was started on its own. Press the button, or let SpotifyJammer open Spotify next time. |
| **"Could not connect directly"** | A few strict networks block direct connections. Try another network or a phone hotspot. |
| **You hear it later than your friend** | Set **Settings > Headphone delay**. |
| **Closing the window does not quit** | Right-click the icon by the clock, perhaps behind the **^**, and press **Quit**. Or turn off running in the background in Settings. |
| **The connection dropped** | Leave it. The app keeps trying for 30 minutes. Press **Leave** to stop. |
| **It broke after a Spotify update** | This depends on the inside of the Spotify app, which can change. [Open an issue](https://github.com/LXLima/SpotifyJammer/issues) with your Spotify version. |

## Updates

The app looks for a new version when it opens and every five minutes after that. It downloads it,
counts down ten seconds, installs and reopens, which takes about 15 seconds. **Not now** puts it off
for an hour, **Install now** does it right away, and it never interrupts a session. While the window is
closed it happens quietly, and the window stays closed. The version and its status are at the bottom left.

## Development

    npm install
    npm start              # run the app
    npm test               # engine, network and update tests
    npm run test:app       # two copies of the app with simulated players
    npm run dist           # build the installer into dist/
    npm run release minor  # test, build and publish a new version to everyone

| | |
|---|---|
| `src/main/sync.js` | keeps one Spotify on the shared timeline, and notices what you do in it |
| `src/main/room.js` | runs a session: who leads, the queue, reconnecting |
| `src/main/network.js` | friends, codes and direct connections |
| `src/main/spotify/` | talks to the Spotify desktop app |
| `src/ui/` | the window; everything that moves is in `motion.js` |

## Not affiliated with Spotify

This is an unofficial hobby project. It is not made, endorsed or supported by Spotify. It controls the
desktop app in a way Spotify does not officially support, which may be against their terms, and a Spotify
update can break it. Use it at your own risk.
