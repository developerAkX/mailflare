# Two domains on your own server

Run one Mailflare for two (or more) domains with several addresses each, next to other applications on a server you already have. The domains may be in different Cloudflare accounts.

```text
receive:  sender -> Cloudflare Email Routing -> relay Worker (one per Cloudflare account) -> HTTPS -> Mailflare
send:     Mailflare -> HTTPS -> Amazon SES -> recipient
```

Port 25 is not used in either direction. The server needs only HTTPS, and may accept it from Cloudflare alone.

## What you need

| Part | Need |
| --- | --- |
| Server | 384 MB of free memory, 2 GB of disk for the image, Docker, and Traefik or another HTTPS proxy |
| Domains | DNS on Cloudflare (free plan) |
| Sending | An AWS account with SES **production access**. In the SES sandbox, mail goes only to verified addresses. |
| Files and backups | A private S3 bucket with public access blocked |

### Accounts and licence

One installation holds all domains. Without a licence it has **one sign-in**, which can own every address on every domain. A second person with their own sign-in needs a Pro or Team licence, and shared inboxes need Team ([managing people](usage/admin-users.md)).

## 1. Build the image

Do not build on a small server that runs other things: the build needs several gigabytes of memory. In a fork, let GitHub do it:

1. Set the repository variable `PUBLISH_IMAGE` to `true`.
2. Run the **Docker image** workflow on your branch.
3. Note the `sha-…` tag at `ghcr.io/<owner>/mailflare`. New packages are private: make it public, or sign in to the registry on the server.

## 2. Prepare AWS

1. In SES, choose a region near the server and request production access.
2. Create an IAM user for sending with the sending permissions of [Amazon SES](provider-ses.md#set-up).
3. Create the S3 bucket, and an IAM user that can only list it and read, write and delete its objects.

## 3. Start Mailflare

1. Point the host name, such as `mail.example.com`, to the server in one of the zones.
2. Copy [`deploy/vps`](../deploy/vps/docker-compose.yml) to the server and fill in `.env` from `.env.example`. In Dokploy, create a **Compose** service with that file and paste the variables into **Environment**.
3. Start it: `docker compose up -d`.
4. Open `https://mail.example.com/setup` at once and create the admin account. **Until you do, anyone who finds the address can.**
5. Turn on two-factor sign-in under **Settings → Security**.

Behind Cloudflare and Traefik together, the server sees Cloudflare's address instead of the visitor's, so visitors who come through the same Cloudflare server share the limit on sign-in attempts.

Another proxy works too: forward the host to port 3000, pass WebSocket upgrades, and allow request bodies of 40 MB.

## 4. Connect each domain

Repeat for every domain. Mailflare needs no Cloudflare token for this.

1. **Mailflare:** under **Admin → Domains**, add the domain, keep Cloudflare as the receiving provider and choose Amazon SES for sending. Press **Setup** on the SES card. It lists three DKIM records.
2. **Cloudflare DNS:** add the three DKIM records as CNAME, **DNS only**, and the DMARC record below.
3. **Mailflare:** create the mailboxes. Unknown addresses are refused, so do this before mail arrives.
4. **Relay Worker:** in the Cloudflare account of this domain, deploy [`deploy/cloudflare-email-relay`](../deploy/cloudflare-email-relay/README.md) with your `https://mail.example.com` and the same `INBOUND_WEBHOOK_SECRET`. One Worker serves all domains of an account.
5. **Cloudflare Email Routing:** enable it for the domain, let it add its MX, SPF and DKIM records, and route the **catch-all** to the Worker.

> **Warning:** Step 5 replaces the domain's MX records. A current mail service stops receiving at that moment, so move old mail first ([import](import.md)).

| Record | Name | Value |
| --- | --- | --- |
| MX, SPF, DKIM for receiving | set by Email Routing | set by Email Routing |
| CNAME, three times | `<token>._domainkey` | `<token>.dkim.amazonses.com` |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:<your address>` |

SES needs no SPF entry: it sends under its own envelope domain, and DMARC passes through DKIM. Ignore the MX and SPF records that Mailflare lists for a domain without a Cloudflare token; they are for receiving on port 25. After two weeks of clean reports, change `p=none` to `p=quarantine`.

## 5. Turn on backups

**Automatic backup is off at first.** Under **Admin → Backups → Settings**, turn it on, daily, and keep 30 days.

With the S3 variables set, mail files and backups are in the bucket and the server keeps only the database. To recover after losing the server: start a new one with the same `.env`, create an admin account, and restore the newest file from `backups/database/` in the bucket. Mail since that backup is missing from the lists. Practise this once.

## 6. Check it

1. Send a message from an outside address to each domain, and one to an address that does not exist: the first arrive, the last bounces.
2. Reply from each domain to a Gmail address. **Show original** must say PASS for DKIM and DMARC.
3. Restart the container and check that nothing is lost.
4. Watch `/api/setup/status` with an uptime monitor. While the server is down, sending servers keep trying for a day or more, so short outages lose no mail.

## Update and roll back

Change `MAILFLARE_IMAGE` to the new tag and run `docker compose up -d`. Take a backup first: migrations only move forward, so going back means the old tag **and** that backup.

## Where to host

Prices per month, checked on 2026-12-29 and without tax. Sending is extra everywhere except on Workers: SES costs $0.10 to $0.16 for 1,000 messages.

| Option | Cost | Memory | Port 25 | Note |
| --- | --- | --- | --- | --- |
| **A server you already have** | $0 | 384 MB of it | not needed | Best value. It shares downtime with what else runs there. |
| Vultr, 1 vCPU | $5, backups $1 | 1 GB | outgoing blocked | Best separate server; has Mumbai |
| Linode | $5, backups $2 | 1 GB | restricted at first | |
| DigitalOcean | $6 | 1 GB | outgoing 25, 465 and 587 blocked | Fine with SES over HTTPS |
| AWS Lightsail | $7 | 1 GB | limited until you ask | Same account as SES |
| Hetzner, Singapore | €7.99 | 4 GB | blocked at first | |
| Cloudflare Workers Paid | $5, includes 3,000 messages | no server | not needed | Least work, but each installation belongs to one Cloudflare account |

Sending directly from your own server instead of through SES would save about a dollar a month for 9,000 messages, and makes delivery to Gmail and Outlook your problem.
