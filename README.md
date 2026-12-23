# Discord Always Online

Keep your Discord account's online status (green icon) active 24/7, regardless of whether you're using the desktop or mobile app.

## Features
- ** Error Notifications** - Optional Discord webhook notifications for errors
- ** Login Protection** - Stops on rejected tokens and never logs in more than 10 times a day per account

> ⚠️ **Warning**: Automating a user account breaks Discord's Terms of Service and can get the account banned. A bot token cannot be used instead: it only keeps the bot itself online, not your account.

## Quick Start

### Option 1: Docker (Recommended)

```bash
# Clone the repository
git clone https://github.com/zbcoding/discord_always_online.git
cd discord_always_online

# Copy and configure environment variables
cp .env.example .env
# Edit .env with your Discord token

# Run with Docker Compose
docker-compose up -d --build

# Check status
curl http://localhost:3000
```

### Option 2: Node.js

```bash
# Clone the repository
git clone https://github.com/zbcoding/discord_always_online.git
cd discord_always_online

# Install dependencies
npm install

# Copy and configure environment variables
cp .env.example .env
# Edit .env with your Discord token

# Start the application
npm start
```

## ⚙️ Configuration

Create a `.env` file in the project root:

```env
# First account (REQUIRED), on a single line
TOKEN0='{"name": "Main account", "token": "your_discord_token", "client_properties": "your_x_super_properties"}'

# More accounts (OPTIONAL): TOKEN1, TOKEN2, and so on

# Discord Webhook URLs for error notifications (OPTIONAL)
WEBHOOK_URL=https://discord.com/api/webhooks/your_webhook_url
WEBHOOK_URL_LOW=https://discord.com/api/webhooks/your_low_priority_webhook_url

# Server Configuration
PORT=3000
```

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TOKEN0`, `TOKEN1`, ... | ✅ Yes | - | One account each, as JSON with the fields below. Gaps in the numbering are fine |
| `CLIENT_PROPERTIES` | ❌ No | - | Shared fallback for accounts without their own `client_properties` |
| `TOKENS` / `TOKEN` | ❌ No | - | Older formats, ignored if a numbered token is set. See `.env.example` |
| `WEBHOOK_URL` | ❌ No | - | Discord webhook for high-priority error notifications |
| `WEBHOOK_URL_LOW` | ❌ No | - | Discord webhook for low-priority error notifications |
| `PORT` | ❌ No | `3000` | Port for the health check server |
| `STATE_DIR` | ❌ No | system temp folder (`/state` in Docker) | Folder for the login history behind the login limit |

Fields of `TOKEN0`, `TOKEN1`, ...:

| Field | Required | Description |
|-------|----------|-------------|
| `token` | ✅ Yes | Discord user token |
| `client_properties` | ✅ Yes | `x-super-properties` header of the browser the token was copied from |
| `name` | ❌ No | Label used in alerts until the account has connected |

## 🔑 Getting Your Discord Token

> ⚠️ **Warning**: Your Discord token is like a password. Never share it or commit it to version control!

Discord logs an account out when its token is used by a client that does not match the browser it was issued to, so copy the token and the browser's identity together:

1. Open a private window, log in at `https://discord.com/login`
2. Press `F12`, go to the **Network** tab and filter by `/api/v9`
3. Click a channel, then select any request in the list
4. Under **Request Headers**, copy `authorization` into the `token` field of `TOKEN0` and `x-super-properties` into its `client_properties` field
5. Close the window **without logging out**, as logging out revokes the token

For another account, repeat this in a new private window and use the next number.

### When to update the client properties

The app sends these properties to Discord unchanged at each login. They do not need to be updated when your browser updates, but should always be replaced together with the token.

| Property | Effect of a mismatch with the original browser |
|----------|------------------------------------------------|
| `browser` | Token is invalidated |
| `os` | Token is invalidated if the IP address changes at the same time |
| Browser version, user agent, build number | No effect observed |

This is based on [community testing](https://github.com/dolfies/discord.py-self/issues/954) of Discord's HTTP API in December 2026, not on official documentation, and may change. Avoid editing individual values by hand, as they should stay consistent with each other.

## 📊 Health Check Endpoint

Visit `http://localhost:3000/` to see:
- Account status
- Whether webhook alerts are being delivered
- Uptime
- Last reconnection time

Example response:
```
Discord Always Online - Health Check

Accounts (1):
    1. YourUsername
       Last: 2025-01-15T10:30:00.000Z

Status: Running
Alerts: Working
Uptime: 42 minutes
Current Time: 2025-01-15T10:35:00.000Z
```


### Reconnecting

- Dropped connections are resumed, waiting 5s and doubling up to 30 min while they keep failing. Three failures in a row send an alert
- Accounts whose token Discord rejects (close code 4003 or 4004) are stopped and an alert is sent
- Each account can log in at most 10 times in 24 hours, also across restarts. After that it is stopped and an alert is sent. A new token starts a new count
- After an unexpected error the app takes all accounts offline, sends an alert and waits for a manual restart
- Re-sends the online status every 3-7 minutes

## 🌐 Deployment Options

### Coolify / VPS (Recommended)
1. Push your code to a Git repository
2. Create a new service in Coolify pointing to your repo
3. Add a `TOKEN0` environment variable in the Coolify dashboard, on a single line and without quotes around the braces:
   - `{"name": "Main account", "token": "your_token", "client_properties": "your_x_super_properties"}`
4. Deploy!

### Render / Railway / Fly.io
1. Connect your GitHub repository
2. Add a `TOKEN0` environment variable in the dashboard, on a single line and without quotes around the braces:
   - `{"name": "Main account", "token": "your_token", "client_properties": "your_x_super_properties"}`
3. Deploy as a web service
4. The app will start automatically

**Note**: On free tiers that auto-sleep, have UptimeRobot or similar open your app URL every 5-10 minutes to keep it awake.

### Self-Hosted Server
```bash
# Clone on your server
git clone https://github.com/zbcoding/discord_always_online.git
cd discord_always_online

# Install dependencies
npm install

# Configure environment
cp .env.example .env
nano .env  # Add your token and client properties

# Run with PM2 (recommended for production)
npm install -g pm2
pm2 start src/index.js --name discord-always-online
pm2 save
pm2 startup
```


## Troubleshooting

### "Token rejected" alert
- Your Discord token has expired or is incorrect
- You may have changed your Discord password (requires a new token)
- The client properties may come from a different browser than the token
- Copy both again using the steps above, then restart the app

### Connection keeps dropping
- Discord might be rate-limiting you
- Check if you have a stable internet connection
- Review logs for specific error messages

### Health check shows "?"
- The bot hasn't connected yet (wait 30 seconds)
- Invalid token preventing connection
- Check console logs for errors

### No error notifications received
- Verify your `WEBHOOK_URL` is correct
- Test the webhook manually with a curl command
- Check that the webhook channel still exists

## 📝 Development

```bash
# Install dependencies
npm install

# Run in development mode
npm run dev

# The app will start and show logs in the console
```
