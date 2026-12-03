// Follow distinct missing-crop phases; never repeat the same uncertain confirmation.
cliLog('COVER_COMMIT_READY ' + JSON.stringify(await completeCoverCrops()));
