# Team release plan

Goal: PGAGI teammates install Meethu, sign in with Google, try it and send feedback. One task at a time, top to bottom.

## Now

- [ ] **2. Vercel: new project** from this repo, Root Directory `server`. Deploy; storage and settings come next.

## Next

- [ ] 3. Vercel: create a private Blob store and connect it.
- [ ] 4. Vercel: add the three settings and deploy ([server/README.md](../../server/README.md)).
- [ ] 5. Put the server address in `.env` and test Google sign-in on this computer.
- [ ] 6. Run one real meeting signed in; check the spend in OpenRouter and Soniox.
- [ ] 7. GitHub: add the three `MEETHU_*` Actions secrets; make the release workflow build Windows and Linux only.
- [ ] 8. Publish the first release.
- [ ] 9. Publish a second release and check that the app updates itself.
- [ ] 10. Send the download link to the team.

## Done

- Google audience set to Internal.
- Checks moved from GitHub to a pre-push hook.
- One public repo, detached from the fork, history cleared, `main` protected.
- Onboarding fixes and intro screens.
- Sign in with a company account, key server, weekly limits.
- Test suite cut to the crucial few hundred.

## Later

- Mac build (needs an Apple certificate).
- Outside users: switch the Google audience to External, or a subscription.
