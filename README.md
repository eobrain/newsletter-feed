# Sift

Sift is a static web application for reading email newsletters directly from a Gmail account, ordering unread issues by a combination of recency and predicted interestingness. Because there is no backend server or database, any user can authorize their own Gmail account in the browser, and all state stays in Gmail.

Live deployment: https://sift.eamonn.org/ (also mirrored at https://newsletter-feed.netlify.app/)

Privacy Policy: https://sift.eamonn.org/privacy.html · Terms of Service: https://sift.eamonn.org/terms.html

## Running Locally

If you have Node.js and `npm` installed, install the dependencies and start the development server:

```bash
npm install
npm run dev
```

To run the unit and integration tests or build the static bundle in `dist/`:

```bash
npm test
npm run build
```

You can deploy the contents of `dist/` to any static web host such as Netlify, GitHub Pages, or a Caddy file server. If you have not set up a Google OAuth Client ID yet, you can click "Preview with Sample Inbox" on the sign-in screen to test the feed, ranking controls, and feedback actions against an in-memory mailbox.

## Google OAuth Configuration

Because this is a purely client-side application, it uses the Google Identity Services OAuth 2.0 token flow against `https://gmail.googleapis.com` with the single scope `https://www.googleapis.com/auth/gmail.modify`.

1. In the Google Cloud Console, enable the Gmail API for a project.
2. On the Google Auth Platform configuration page, add the `https://www.googleapis.com/auth/gmail.modify` scope. While the app is in Testing mode on Google Cloud, add the Gmail addresses that will use it under Test Users.
3. Create an OAuth 2.0 Client ID of type "Web application" and add your origin (`https://sift.eamonn.org` for production, `https://newsletter-feed.netlify.app` for Netlify previews, or `http://localhost:5173` for local development, with no trailing slash) under Authorized JavaScript origins.
4. Either set `VITE_GOOGLE_CLIENT_ID` in Netlify's environment variables (or `.env.local` locally) before building, pass `?client_id=YOUR_CLIENT_ID` in the URL, or paste the Client ID into the sign-in form.

For instructions on moving a deployment out of Google Cloud's Testing mode and completing Google OAuth Brand and Restricted Scope verification, see [docs/google-oauth-verification.md](./docs/google-oauth-verification.md).

## How State Is Stored in Gmail

The application never uses `localStorage`, `IndexedDB`, or an external server to store mail or user preferences, and it never deletes or trashes messages (`messages.delete`, `messages.trash`, `TRASH`, and `SPAM` are blocked in the client, and `gmail.modify` does not grant permanent deletion).

Instead, state maps onto Gmail system labels and hidden user labels (`labelListVisibility: "labelHide"`, `messageListVisibility: "hide"`):

1. Unread and read state uses Gmail's native `UNREAD` label. Opening an issue removes `UNREAD`, which moves the message out of the main feed and into the Read tab.
2. Archiving removes `INBOX`, and starring toggles `STARRED`.
3. Feedback on an individual email applies `NewsletterFeed/Liked` or `NewsletterFeed/Disliked` to that message.
4. Feedback on a newsletter subscription creates or renames a hidden label `NewsletterFeed/Sub/<up|down|neutral>/<key>`.
5. Manual sender overrides use `NewsletterFeed/Override/<include|exclude|auto>/<key>`, so you can exclude an automated sender that has a `List-Unsubscribe` header or include a newsletter that lacks one.
6. Reader settings (the recency-versus-interest slider, whether reading also archives in Gmail, remote image blocking, and the fetch window in days) live in a single `NewsletterFeed/Prefs/b<blend>_a<archive>_i<images>_w<days>` label updated in place with `PATCH`.

## Ranking

Newsletters are detected from recent messages (by default the last 21 days, capped at 180 messages) using `List-Unsubscribe`, `List-Id`, bulk precedence headers, and common newsletter domains, while filtering out obvious receipts and verification emails. Google Alerts are split by alert topic rather than grouped under a single sender address.

For each unread newsletter issue, the client estimates an interestingness probability $P \in (0, 1)$ by combining two signals in log-odds space:

1. An Empirical Bayes score for the publication, computed from explicit newsletter ratings, explicit email ratings, stars, and the historical read rate on older issues.
2. A smoothed token log-odds score over subject and snippet words learned from the rated and read messages in the fetched window.

Given an issue age $t$ in hours and the slider setting $\alpha \in [0, 1]$, the main feed orders unread issues by:

$$\text{score} = \frac{P^{2\alpha}}{\left(1 + \frac{t}{18}\right)^{2(1 - \alpha)}}$$

Setting $\alpha = 0$ gives strict reverse-chronological order, setting $\alpha = 1$ orders purely by predicted interestingness, and the default ($\alpha = 0.55$) balances the two so that a high-interest newsletter from earlier in the day stays ahead of a brand-new low-interest one without letting stale items sit at the top forever.

## Limitations

1. Because the ranking model trains only on the recent batch of messages fetched from Gmail, topic predictions start out modest until you have read or rated a handful of issues, although newsletter-level ratings take effect immediately.
2. Google's browser token flow issues access tokens that expire after one hour, so long-lived tabs may prompt to re-authorize if silent renewal is blocked by browser third-party cookie settings.
3. Unless a Google Cloud OAuth app goes through Google's CASA security verification for the sensitive `gmail.modify` scope, external users outside your configured Google Cloud Test Users list will see an unverified-app warning or block during sign-in.
