# Roblox Limited Sniper

Watch the Rolimon’s and RoUtility deals pages in Microsoft Edge for Roblox Limiteds listed below their displayed Value. Run in preview mode or send qualifying deals to Discord. Alerts include a link so you can review the listing and buy manually.

## Set up on Windows

Install Microsoft Edge and Python 3.11 or newer, then run these commands from the repository folder in PowerShell.

```powershell
python -m pip install -r requirements-edge.txt
Copy-Item watchlist.example.toml watchlist.toml
python dashboard.py
```

The dashboard opens at `http://127.0.0.1:8765`. You can also open it with `Start Dashboard.cmd`. Add the items you want to watch and set their discount thresholds. Choose **Preview**, click **Start watcher**, and open **Watcher log** to follow activity. Restart the watcher after editing the watchlist.

To preview from the command line, run `python edge_watcher.py --duration 60`. You can also use `Start Edge Watcher.cmd` and choose **P**. Keep the two deals tabs open while watching. The watcher reloads a tab if it stops reporting activity.

## Discord alerts

Create a Discord channel webhook and save its URL using the hidden prompt.

```powershell
python edge_watcher.py --set-webhook
```

Choose **Send Discord alerts** in the dashboard, **A** in the standalone launcher, or run `python edge_watcher.py --send-discord`. Run one watcher at a time. The dashboard’s **Discord mentions** setting lets you specify which user IDs to ping.

Git ignores the saved webhook, mention settings, personal watchlist, and SQLite alert history. You can also set the webhook through the `DISCORD_WEBHOOK_URL` environment variable.
