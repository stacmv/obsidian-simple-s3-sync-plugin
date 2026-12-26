# Troubleshooting

## "Trust anchor for certification path not found" on mobile

The sync fails on a phone while the same bucket works everywhere else. The endpoint answered — the
device simply refused its certificate.

### What the error means

The endpoint's certificate chain ends at a root CA. Every device decides whether to trust that root
from its own *certificate store*, and the stores differ by platform:

| Client | Certificate store | Updated with |
|--------|-------------------|--------------|
| Chrome (desktop and Android) | Chrome Root Store | Chrome |
| Obsidian on Android | Android system store (`/system/etc/security/cacerts`, plus the Conscrypt APEX module from Android 14) | The OS |
| Obsidian on iOS | Apple trust store | iOS |
| Obsidian on desktop | Electron/Chromium store | The plugin's Electron build |

So a URL that opens in Chrome on the same phone can still be refused by Obsidian: Chrome keeps its
own root list, while Obsidian on mobile goes through the operating system's.

### The likely cause

A root CA that was issued recently. `GlobalSign Root R46` entered the Android system store in
**Android 14** and the Apple store in **iOS 15**; on older systems the chain cannot be built, and
the handshake is refused. The provider's own documentation names this exact case for Timeweb Cloud
(`s3.timeweb.cloud`, `s3.timeweb.com`), whose chain ends in `GlobalSign Root R46`.

Newer roots are issued on a schedule, so a provider can move an endpoint onto a newer chain without
warning. The fix that survives the next rotation is a hostname whose chain ends in an older root.

### Find out which chain an endpoint uses

```bash
node scripts/s3-chain.mjs https://s3.example.com
```

It prints the full chain, the root it ends at, and whether this machine trusts it. The same
information in any browser: open the endpoint URL, click the padlock, then "Certificate" and
"Certification path".

### Fixes, in order of how likely they are to work

1. **Update the OS.** Roots ship with OS updates; a system that predates the root cannot be
   convinced otherwise. This also fixes every other app on the device.
2. **Use another hostname for the same bucket.** Many providers expose the same storage under
   several hostnames with different chains. Only the hostname changes — bucket, keys, region and
   credentials stay the same, and the data does not move. For Timeweb Cloud, `s3.twcstorage.ru`
   chains to `GlobalSign Root CA - R3`, which every Android and iOS trusts, while
   `s3.timeweb.cloud` chains to `GlobalSign Root R46` (Android 14+ / iOS 15+).
3. **Install the missing root into the system store.** On Android, apps targeting API 24+ ignore
   user-installed certificates by default, so installing the `.crt` through Settings is not enough —
   it needs a system-level install, which means root or an MDM. On iOS, a manually installed root
   must additionally be enabled under Settings → General → About → Certificate Trust Settings.

### Why the plugin says what it says

The plugin used to report this failure as *"Cannot reach `<host>`: no answer within 5s after 2
attempts. Check the internet connection, VPN/proxy rules and the endpoint address."* — a
network diagnosis for a certificate problem, which sent the reader to the router.

Now a refused certificate is its own error (`S3TlsTrustError` in `src/s3.ts`):

- it names the endpoint and says the endpoint **answered**;
- it distinguishes the three causes — untrusted root, host name mismatch, expired certificate;
- it lists the fixes above, in order;
- it is **not retried**: the same handshake on a fresh socket fails the same way, so retrying only
  delayed the explanation.

### What you see, and how to get the rest

The sync modal shows a headline and three to five short lines:

```
Certificate of s3.timeweb.cloud is not trusted by this device
The endpoint answered, but this device does not trust the root its certificate chain ends at.
Fix, most likely first:
1. Update the OS — certificate roots ship with OS updates.
2. Use another endpoint host for the same bucket (same bucket, keys and region).
3. Install that root into the system certificate store.
```

A dialog on a phone has room for that and no more, and selecting text in a small window is a
chore — so the **Copy details** button puts the whole report on the clipboard: the endpoint, the
reason, the platform's own wording ("Trust anchor for certification path not found") and all
three fixes spelled out. Paste it into a chat, a bug report or a note.

The "Test S3 connection" command does the same: a short notice, and the details copied to the
clipboard.

In the headless CLI the full report is printed — a terminal has room for it.

### If another app on the same phone syncs fine

That app is probably not reaching S3 over TLS from the phone at all. A browser-based client that
talks to its own backend (which then talks to S3) never validates S3's certificate on the phone —
the backend does, with its own certificate store. Check where the S3 connection actually starts
before concluding the phone's network is at fault.
