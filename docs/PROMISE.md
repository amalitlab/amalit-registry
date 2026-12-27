# What the Amalit registry knows about you

Amalit runs on many servers. Some we run, like `us.amalit.ai` and `eu.amalit.ai`. Others are run by organizations for themselves. The **registry** is a small service that makes sure a name, such as your handle or your organization's address in Amalit (for example `micromentor.org`), is used only once across all of them.

We built the registry to know as little about you as possible. This page says exactly what it knows, what it never knows, and where our promise ends.

## What the registry stores

- **Names, and whether each is taken.** For example, the handle `holger` is in use. Apart from the short-lived sealed copy and the emergency notes described below, it does not store whose it is or which server took it. While a sign-up or a rename is in progress, for up to about an hour, it keeps a deadline for finishing it, and deletes that deadline afterwards. It never keeps the time a name was taken.
- **Identity numbers, and whether each is active.** When you sign up, you get a random identity number. It is not made from your name or the time, and it reveals nothing about you. The registry stores the number and its state (active, suspended or deleted), nothing else.
- **The servers it knows:** those that have joined the network, those that have applied, and those that are paused or were removed, with their addresses and public keys. Every server is approved by Amalit before it joins.
- **Suspensions.** If a server suspends an identity, the registry records which server did it, so that only that server, or Amalit, can lift it. Apart from the short-lived sealed copy and the emergency notes described below, this is the one place where the registry stores an identity number beside a server.

## What the registry never stores

- **Your handle together with your identity number.** The two are kept apart, in separate tables that nothing connects. They meet in one place only: a signed receipt that your own servers keep, apart from the short-lived sealed copy and the emergency notes described below.
- **Which servers you use.** The registry is not told when you create an account on another server, and it does not ask. The only exceptions are the two emergency procedures below.
- **Your email address, your name, your password, or your sign-in accounts** (Google, Apple, GitHub). These stay on the servers where you have accounts.
- **Your content.** Nothing you write or store on a server reaches the registry.

## How we hold ourselves to this

These are rules in the code, and most are checked by an automated test:
- Apart from the short-lived sealed copy and the emergency notes described below, no table or column links a name to an identity number, and the two are never written in the same database step or at the same moment.
- The database keeps no history of its statements, and the service refuses to start if that history is switched on.
- Logs are kept for troubleshooting only. They record the time, the route and the result, and never a name, an identity number or a request's contents. When a name is reserved or renamed, the log does not record which server asked. Logs are deleted after 14 days, and database recovery files after 3 days.
- No name or identity number appears in a web address, so the network equipment in front of the registry cannot record one either.
- The registry's signing key is held by a key service that only ever sees a fingerprint of what is signed, never your name or your number.
- The code is open source under the MIT license, so anyone can check these rules: https://github.com/amalitlab/amalit-registry

## Where our promise ends

We want you to know the limits as well:
- **While it is working, the registry briefly sees a name next to an identity number.** That happens whenever it handles a receipt, which holds a name, an identity number and the server that holds them: when it signs one at sign-up or a rename, and when servers show it receipts during the two emergency procedures below. At a sign-up or a rename it keeps this only sealed, under a key it does not store, for up to about half an hour, and then deletes it, and from the database recovery files 3 days later. In the emergency procedures it keeps only the notes described below. Someone who changed the code or watched the running system could still record it. Our promise is about how we run the registry, not something its data makes impossible on its own.
- **A rename shows that two names belonged together,** but not to whom.
- **Two rare emergency procedures are run by Amalit staff.** One replaces the registry's signing key after a break-in. The other moves a person's home to another server when their first server has closed or been removed. While one of these runs, the registry keeps a name beside the server that holds or reports it, and, for the key replacement, beside a coded form of the identity number, made with a key that is destroyed when the procedure ends. The database alone is not enough to turn it back into the number, but someone who controlled the running registry during the procedure could. During the key replacement, servers also show the registry the accounts people opened on them by a link from another server, so it can find accounts made with a forged receipt. The registry compares each with what the holding server showed. It keeps nothing for the ones that match, and keeps the ones that do not match beside the server that showed them and the coded form of the identity number. An account can fail to match for an honest reason, such as a rename. For someone with accounts on several servers, these notes can add up to a list of those servers until the procedure ends. Only Amalit staff running the procedure see them. The server that showed an account is told only whether it matched and, later, what staff decided. It deletes all of it when the procedure ends, and from the database recovery files 3 days later.
- **When a server checks for suspensions,** it asks about a group of at least about 1,000 identity numbers that share the same first characters, never about one. The registry learns only that the server asked about one of them.
- **Every joined server is told about every suspension,** so that it can act on it. A suspension shows a server an identity number, never a name.
- **Each server knows its own users.** This page is about the registry only. Each server has its own privacy policy, and you trust each server you sign up with separately.

## What this means for you

- **Your accounts are separate on each server.** To use a second server, you sign in there too. To delete your account, you delete it on each server where you have one. A server will remind you of the servers it linked your account to, but the registry cannot list them, because it does not know (except for some people during an emergency procedure, as described above).
- **Your handle stays reserved after you delete an account,** so nobody else can take it and pretend to be you.
- **If a server suspends you,** other servers in the network are told. Each server decides for itself what it does with that.

## Where the registry runs

On Amalit's servers in the United States. It holds no email addresses, names or content.

## Changes to this page

If any of this changes, we will update this page before the change takes effect, and say what changed and when.

*Last updated: 2026-12-27*
