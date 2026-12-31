# Team release plan

Goal: PGAGI teammates install Meethu, sign in with Google, try it and send feedback. One task at a time, top to bottom.

## Now

- [ ] **4. Vercel: connect a free Upstash Redis** to the project.

## Next

- [ ] 4b. Vercel: add `GOOGLE_CLIENT_ID`, `OPENROUTER_API_KEY`, `SONIOX_API_KEY` and redeploy ([server/README.md](../../server/README.md)).
- [ ] 5. Put the server address in `.env` and test Google sign-in on this computer.
- [ ] 6. Run one real meeting signed in; check the spend in OpenRouter and Soniox.
- [ ] 7. GitHub: add the three `MEETHU_*` Actions secrets; make the release workflow build Windows and Linux only.
- [ ] 8. Publish the first release.
- [ ] 9. Publish a second release and check that the app updates itself.
- [ ] 10. Send the download link to the team.

## Done

- Server changed to pass model calls through, so no company key reaches the app (the Blob store can be deleted).
- Vercel project deployed.
- Google audience set to Internal.
- Checks moved from GitHub to a pre-push hook.
- One public repo, detached from the fork, history cleared, `main` protected.
- Onboarding fixes and intro screens.
- Sign in with a company account, key server, weekly limits.
- Test suite cut to the crucial few hundred.

## Later

- Mac build (needs an Apple certificate).
- Outside users: switch the Google audience to External, or a subscription.
