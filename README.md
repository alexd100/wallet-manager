# Wallet Manager

Simple local backend + frontend for managing WalletWallet passes.

## Setup

1. Sign up at [walletwallet.dev](https://walletwallet.dev) and get your API key (`ww_live_...`).

2. Copy the example env:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and paste your real key into `WW_API_KEY`.

3. Install and run:
   ```bash
   npm install
   npm start
   ```

4. Open http://localhost:3000

## What it does

- Creates passes via `POST /api/passes`
- Stores serial numbers and last payload locally in `passes.json`
- Updates passes with `PUT`
- Sends lock-screen notifications (via the `notification` field)
- Revokes passes
- Shows monthly usage

## Notes

- Your API key stays on the server (never exposed to the browser).
- Free plan: 1,000 passes/month. Live updates + custom branding need Pro.
- The frontend is intentionally plain so you can restyle it.
- Passes are tracked only in this app’s `passes.json`. If you create passes elsewhere, they won’t appear here.

## API key security

Never commit your `.env` file. The `.env.example` is safe to share.
