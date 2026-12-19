# Google OAuth Verification Guide for Sift

Moving Sift out of Google Cloud's "Testing" mode (capped at 100 manually listed test users, with an unverified-app warning and blocks on Advanced Protection accounts) into an approved "In production" application requires passing two reviews on the Google Auth Platform:

1. Brand Verification, which checks domain ownership in Google Search Console, the homepage at `https://sift.eamonn.org/`, the "Sign in with Google" button branding, the `120x120` PNG app logo, and crawlable Privacy Policy and Terms of Service pages on the same domain.
2. Restricted Scope Verification for `https://www.googleapis.com/auth/gmail.modify`, which checks Limited Use compliance, why a narrower scope cannot work, an unlisted YouTube demonstration video, and whether user data touches a developer-controlled server (the trigger for a CASA security assessment).

The static compliance pages (`public/privacy.html` and `public/terms.html`), pre-rendered homepage metadata (`index.html`), Google-branded sign-in button, `120x120` PNG icon (`public/icon-120.png`), and strict `Content-Security-Policy` header (`netlify.toml`) are already built into this repository. Follow the steps below to complete the DNS, Search Console, video, and Google Cloud Console submission.

## 1. Attach `sift.eamonn.org` to Netlify

Google refuses `*.netlify.app` URLs for OAuth Brand Verification because `netlify.app` is on the Public Suffix List and cannot be verified as a top private domain in Google Search Console.

1. In the DreamHost panel under **Websites -> Manage Domains**, open the DNS settings for `eamonn.org` and add a `CNAME` record with host `sift` pointing to `newsletter-feed.netlify.app`.
2. In Netlify under the `newsletter-feed` project, open **Domain management -> Add a domain**, enter `sift.eamonn.org`, and confirm that you own `eamonn.org`.
3. Wait a few minutes for DNS propagation and for Netlify to issue the Let's Encrypt TLS certificate, then verify that these three URLs load over HTTPS with status `200` and no redirects:
   - `https://sift.eamonn.org/`
   - `https://sift.eamonn.org/privacy.html`
   - `https://sift.eamonn.org/terms.html`

## 2. Verify `eamonn.org` in Google Search Console

The Google account that owns the Google Cloud project (`1040938254276`) must be a verified owner of `eamonn.org` in Google Search Console.

1. Sign into [Google Search Console](https://search.google.com/search-console) using the exact Google account that owns the Sift Google Cloud project.
2. If `eamonn.org` is not already listed as a verified **Domain** property under that account, click **Add property**, enter `eamonn.org` under the **Domain** option, copy the `google-site-verification=...` TXT string, add it as a `TXT` record on `@` for `eamonn.org` in DreamHost DNS, and click **Verify**.

## 3. Configure Google Cloud Console (Google Auth Platform)

Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) in the Google Cloud project for Client ID `1040938254276-065lhj3tlkl34gblvvour5d3arcvqv77.apps.googleusercontent.com`.

### Clients

Open the Web application OAuth Client (`1040938254276-065lhj3tlkl34gblvvour5d3arcvqv77.apps.googleusercontent.com`) and make sure **Authorized JavaScript origins** includes:

- `https://sift.eamonn.org`
- `https://newsletter-feed.netlify.app` (optional, for Netlify deploy previews while testing)
- `http://localhost:5173` (optional, for local development)

Save the client configuration.

### Branding

Fill in the **Branding** page with exact matches to the deployed site:

- **App name**: `Sift`
- **User support email**: select your account address (or `e@obrain.com` if configured as a Google Group / alternate email on the project owner account)
- **App logo**: upload `public/icon-120.png` from this repository (`120x120` PNG, 1.2 KB)
- **Application home page**: `https://sift.eamonn.org/`
- **Application privacy policy link**: `https://sift.eamonn.org/privacy.html`
- **Application terms of service link**: `https://sift.eamonn.org/terms.html`
- **Authorized domains**: `eamonn.org`
- **Developer contact information**: `e@obrain.com`

Save the Branding page.

### Data Access (Scopes)

Confirm that **Data Access** lists only the scopes actually used:

- `https://www.googleapis.com/auth/gmail.modify` (plus default OpenID/email/profile scopes if automatically attached by Google Cloud Console; do not add `mail.google.com` or any unused scopes).

### Audience

Under **Audience**, click **Publish App** to switch Publishing status from **Testing** to **In production**. This enables the **Verification Center** workflow for brand and restricted-scope review.

## 4. Record the Unlisted YouTube Demo Video

Google reviewers reject restricted-scope submissions more often over demo video omissions than over anything else. Record a single, unedited screen capture (60 to 90 seconds, no background music needed, clear English UI) that shows every item below:

1. Show the full browser window including the **address bar** for the entire recording, with browser language set to English.
2. Start on `https://sift.eamonn.org/`. Pause briefly so the `Sift` heading, description, **Sign in with Google** button, and footer **Privacy Policy** link are all clearly visible, and click **Privacy Policy** (or open it briefly) to show `https://sift.eamonn.org/privacy.html` on the same domain.
3. Click **Sign in with Google**. When the Google OAuth consent popup window opens, **widen the popup window** so its address bar visibly shows `client_id=1040938254276-065lhj3tlkl34gblvvour5d3arcvqv77.apps.googleusercontent.com` in the URL.
4. Show the full OAuth consent screen in English displaying the app name `Sift` and the requested Gmail permission ("Read, compose, and send emails from your Gmail account" / modify messages and labels), and click **Continue** / **Allow**.
5. Once the feed loads in Sift:
   - Briefly open Chrome DevTools -> **Network** filtered to `googleapis.com` for a few seconds so the reviewer can see requests going directly from the browser to `gmail.googleapis.com` with no backend server calls.
   - Click an unread newsletter to open it (demonstrating message body read + removing the `UNREAD` label).
   - Click the thumbs-up button (`NewsletterFeed/Liked` label), toggle **Star** (`STARRED` label), click **Archive** (removing `INBOX`), and adjust the **Newest / Interesting** blend slider (`NewsletterFeed/Prefs/*` label).
6. Upload the video to YouTube with visibility set to **Unlisted** (not Private, because Google reviewers cannot open Private links) and copy the YouTube URL.

## 5. Copy-Paste Answers for Verification Center

When filling out the Verification Center questionnaire under **Google Auth Platform -> Verification Center**, paste or adapt the text blocks below.

### App Purpose and How It Works

```text
Sift (https://sift.eamonn.org/) is a free, open-source, purely client-side web application (source code: https://github.com/eobrain/newsletter-feed) for reading email newsletters directly from a user's own Gmail account. It detects newsletter subscriptions in recent Gmail messages from bulk-mail headers (such as List-Unsubscribe and List-Id), ranks unread newsletter issues in the user's browser by a user-tunable blend of recency and predicted interestingness, renders selected newsletters in a sandboxed iframe with remote tracking pixels blocked by default, and syncs read/unread state, stars, archive state, ratings, and reader preferences exclusively as Gmail labels inside the user's own Gmail account.
```

### Justification for `https://www.googleapis.com/auth/gmail.modify` (Why Narrower Scopes Are Insufficient)

```text
Sift requires https://www.googleapis.com/auth/gmail.modify because its core functionality both displays full newsletter bodies and modifies message and user labels in the user's Gmail account, while never deleting mail:

1. Why gmail.metadata and gmail.labels are insufficient: Sift is a newsletter reader that renders the full MIME HTML/plain-text body and inline cid: attachments of newsletter emails (via users.messages.get with format=full), which gmail.metadata and gmail.labels do not permit.
2. Why gmail.readonly is insufficient: Because Sift has no backend server or external database, all user state is stored directly in the user's Gmail account. When a user reads an issue, marks it unread, stars it, archives it, rates an issue or subscription, excludes a non-newsletter sender, or updates reader settings, Sift modifies native labels (UNREAD, STARRED, INBOX) via users.messages.modify and creates/updates hidden NewsletterFeed/* user labels via users.labels.create and users.labels.patch.
3. Why full mail.google.com access is NOT requested: Sift never permanently deletes messages. Furthermore, Sift explicitly blocks messages.delete, messages.trash, batchDelete, TRASH, and SPAM label mutations at runtime in client code.
```

### Client-Side-Only Data Flow Statement (CASA Applicability)

```text
Sift is a 100% static client-side Single Page Application with zero backend servers, zero databases, zero proxy endpoints, and zero third-party analytics or AI API calls:

1. Static delivery only: https://sift.eamonn.org/ serves only static HTML, CSS, JavaScript, and icon assets built from the public repository https://github.com/eobrain/newsletter-feed.
2. Direct browser-to-Google data flow: OAuth 2.0 access tokens are obtained in the browser via Google Identity Services (accounts.google.com/gsi/client) and held strictly in volatile JavaScript memory (never written to localStorage, IndexedDB, cookies, or any server). All Gmail API calls go directly from the user's browser over HTTPS to https://gmail.googleapis.com.
3. Browser-enforced Content-Security-Policy: The site serves an HTTP Content-Security-Policy header with "connect-src 'self' https://gmail.googleapis.com https://accounts.google.com https://oauth2.googleapis.com" and "form-action 'none'", enforcing in the browser that no Google user data or OAuth token can be transmitted to any developer-operated or third-party server.

Because no Google user data or OAuth credentials are ever accessed by, transmitted through, or stored on any developer or third-party server, server-side data storage/transmission is absent for CASA scoping purposes.
```

## 6. Handling Follow-Up Emails from Google Trust and Safety

After submitting in the Verification Center:

1. Brand verification usually completes within 2 to 5 business days.
2. Restricted-scope review typically replies by email (from `api-oauth-dev-verification-reply@google.com`) within 1 to 3 weeks. Watch the inbox for `e@obrain.com` and the Google Cloud project owner address.
3. If the reviewer sends an automated template asking to initiate a **CASA Tier 2** assessment, reply promptly on that thread restating the **Client-Side-Only Data Flow Statement** above (pointing to the open-source repo `https://github.com/eobrain/newsletter-feed` and the `connect-src` `Content-Security-Policy` header on `https://sift.eamonn.org/`) and ask them to confirm whether CASA is waived for a purely local/browser-executed application with zero server data transmission, or whether they want the free Tier 2 open-source self-scan submitted via the CASA portal.
