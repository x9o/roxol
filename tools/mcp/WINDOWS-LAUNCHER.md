# Start Roxol on Windows

Double-click [start-roxol.bat](../../start-roxol.bat) in the Roxol folder. It starts Roxol and the configured tunnel in one window, prints the URL ending in `/mcp`, and checks that the public URL reaches Roxol.

## Set up a fixed URL with ngrok

1. Install ngrok for Windows and use `ngrok config add-authtoken` to save your account's authtoken in ngrok's local config. Find your assigned hostname on the ngrok dashboard. [ngrok Windows setup](https://ngrok.com/download/windows)
2. In the Git-ignored `tools/mcp/.env`, set `ROXOL_NGROK_HOST` to the assigned hostname, such as `your-name.ngrok-free.dev`. Use the hostname alone. The launcher defaults to port `8788` and accepts `PORT` in the same file for ngrok if you need a different local port.
3. Double-click `start-roxol.bat` and wait for **Public MCP check passed**. Configure ChatGPT with the printed HTTPS URL, including `/mcp`, and choose **No authentication**. The ngrok authtoken stays in ngrok's local config.

The same hostname works across launcher restarts and PC reboots. If `ROXOL_NGROK_HOST` is unset, the launcher uses a Cloudflare Quick Tunnel.

## After turning on your PC

1. Connect Surfshark if you use it for ChatGPT.
2. Double-click `start-roxol.bat`. Wait for **ChatGPT MCP URL**. Keep the launcher window open and the PC awake.
3. In **ChatGPT → Plugins → Roxol**, use the printed URL as the server URL. Include the `/mcp` at the end. If you haven’t connected Roxol before, use **Add custom MCP server**. [Connection settings](README.md#4-connect-in-chatgpt)
4. In a chat, select **@Roxol** and ask it to get trade proofs for item ID `439945661`.

The launcher uses port `8788` by default. The Roxol server loads `ROXOL_DISCORD_TOKEN` from the Git-ignored `tools/mcp/.env`. If you saved the credential for the BIA comparison, restart the launcher to use it for MCP proofs. [Token setup](README.md#trade-proofs)

## Proof cache and reviewers

Roxol stores proof search results and submitted screenshot reviews under `%LOCALAPPDATA%\Roxol\proof-cache`. Set `ROXOL_PROOF_CACHE_DIR` in `tools/mcp/.env` to use a different directory. A cold lookup searches the last 30 days. While the server runs, recently used items refresh after an hour. Each refresh searches from the last completed check, with five minutes of overlap for Discord indexing delays. Trade context prices the full eligible 30-day sample of reviewed or indexed proofs using the current market feed. The per-item display limit controls which additional proof posts appear for review.

The launcher prints a **Private ChatGPT reviewer URL**. Use that URL as the server URL for your personal Roxol connection in ChatGPT and select **No authentication**. The private URL itself grants review access, so keep it out of shared chats and documentation. The public `/mcp` URL supports reading proofs. Other trusted MCP clients can use `ROXOL_PROOF_REVIEW_TOKEN` and an `Authorization: Bearer` header on the public endpoint. Existing reviewed-proof exports are loaded alongside new reviews.

## Stop or restart

Close the launcher window or press **Ctrl+C** to stop Roxol and its tunnel. If Windows asks whether to terminate the batch job after **Ctrl+C**, type **Y**. The launcher cleans up both processes on exit, including when ngrok is installed from the Microsoft Store. Double-click the launcher again to restart both.

Each new Quick Tunnel gets a new URL. Paste the new address into ChatGPT after a reboot or tunnel restart. A named Cloudflare Tunnel with a hostname on your domain can keep the URL stable. [Cloudflare tunnel documentation](https://developers.cloudflare.com/tunnel/concepts/)

## If the launcher stops with an error

| Message or symptom | What to check |
| --- | --- |
| Port `8788` is already in use | Roxol may already be running. Close the older launcher or stop the manually started Roxol server before launching a new one. |
| Missing Node, MCP dependencies, or `cloudflared.exe` | Follow [the one-time installation steps](README.md#1-install-once). The launcher finds Cloudflare on your PATH, in `%LOCALAPPDATA%\Roxol\bin`, or in the existing `%TEMP%\roxol-cloudflared` folder. |
| Missing `ngrok.exe` or an ngrok startup error | Confirm `ngrok version` works in a new terminal, check the saved authtoken, and confirm that `ROXOL_NGROK_HOST` matches the hostname assigned to your account. |
| ChatGPT can’t connect | Check that the launcher is still open and ChatGPT uses the URL it printed on this run. |
| The proof result shows `discord.httpStatus: 401` or `403` | Check that `ROXOL_DISCORD_TOKEN` is current and the account can read Rolimon's `value-requests` channel. Restart after updating the credential. Compare `instanceId` across localhost, the public URL, and ChatGPT to identify the running server. |
