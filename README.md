# SpotifyJammer

Listen to Spotify with a friend, in step. Press pause, play, seek or skip on either side, in
Spotify itself or in this app, and it happens on both. Each person streams from their own
Spotify account; only "what, where and when" travels between you, over a direct encrypted
connection.

## Getting started

Both of you need Windows and the Spotify desktop app, signed in.

1. Download `SpotifyJammer-Setup` from the [latest release](https://github.com/LXLima/SpotifyJammer/releases/latest) and run it. It is not code-signed, so Windows may show a
   SmartScreen warning. If Windows Firewall asks, allow it.
2. Press **Reopen Spotify** once. Spotify restarts with its local control port on.
3. One of you presses **Copy my code** and sends it to the other, who pastes it under **Add a friend**.
   The first person presses **Accept**.
4. Press **Listen together**. The other presses **Join**.

Whoever picks a song or playlist leads: the other hears that queue. Volume stays separate.
If your headphones are Bluetooth, use **Settings > Headphone delay**.

## Good to know

- If Spotify is closed, SpotifyJammer opens it for you. Opened the normal way first, it has to be reopened from the app.
- While Spotify runs with its control port on, other programs on your PC could control Spotify and read what its window can, too. The port is not reachable from the network.
- Joining replaces your own Spotify queue. It is put back when you leave.
- Accepted friends can browse and copy your playlists, private ones and Liked songs included. Turn this off in Settings.
- The connection is direct, so friends, and anyone who connects with your friend code, can see your IP address. Only share the code with people you trust.
- Lyrics come from your own Spotify, for songs that have them there. They are not saved or sent to your friend.
- Finding each other uses the public HyperDHT network (the same idea as BitTorrent's). No music or playlist passes through it. On a few strict networks a direct connection is impossible.
- This drives the Spotify app in a way Spotify does not officially support. A Spotify update can break it, and it may be against their terms.

## Updates

The app looks for a newer release on GitHub when it opens, every 30 minutes while it is open, and
when a friend turns out to have a newer version. It downloads it, installs it and reopens, after a
short countdown you can put off. It never does this in the middle of a session.
The version and update status are at the bottom left.

## For development

    npm install
    npm start            # run the app
    npm test             # engine and networking tests
    npm run test:app     # two copies of the app with simulated players
    npm run dist         # build the installer into dist/
    npm run release minor  # test, build and publish a new version to everyone

`src/main/sync.js` keeps one Spotify on the shared timeline, `room.js` runs a session,
`network.js` handles friends, and `spotify/` talks to the Spotify client.
