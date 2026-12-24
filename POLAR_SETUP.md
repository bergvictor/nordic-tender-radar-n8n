# Polar.sh $29/mo Card Checkout Activation (60-Second Setup)

`https://nordic-tender-radar.levitinvlad.workers.dev` already accepts instant Base Mainnet USDC via x402 (`$0.02-$0.05/call`) and is indexed on `nofreecrawl` and `Lordevo`.

To activate **$29/mo credit card subscriptions** via Polar.sh (Merchant of Record -> Stripe Connect Norway payouts):

1. Create a `$29/mo` recurring product in [Polar.sh](https://polar.sh/) named `Nordic Tender & Brreg Radar Pro` and copy its Checkout Link (`https://buy.polar.sh/...`).
2. Add a Webhook in Polar.sh:
   - **Endpoint URL:** `https://nordic-tender-radar.levitinvlad.workers.dev/webhooks/polar`
   - **Events:** `subscription.active`, `order.paid`, `subscription.revoked`, `subscription.canceled`
   - Copy the `whsec_...` signing secret.
3. Update `POLAR_CHECKOUT_URL` in `wrangler.toml`, set the secret, and deploy:
   ```powershell
   cd C:\Users\bergv\.gemini\antigravity\scratch\nordic-tender-radar
   npx wrangler secret put POLAR_WEBHOOK_SECRET
   npx wrangler deploy
   ```
   The landing page CTA automatically switches from x402-only to the live Polar.sh `$29/mo` checkout button as soon as `POLAR_CHECKOUT_URL` is a `buy.polar.sh` link.
