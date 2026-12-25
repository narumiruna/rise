---

"@narumitw/rise": patch

---

Read Worker secrets from `.env.production` for deployment and webhook registration. Rename `.secrets.production` to `.env.production` before running either command. Deployments now use Wrangler authentication directly and no longer require a separate `.env` file.
