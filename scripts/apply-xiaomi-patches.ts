import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SPOOFED_APPLICATION_ID = 'com.apple.android.music'

export function transformBuildGradle(content: string): { content: string; changed: boolean } {
	const pattern = /^(\s*applicationId\s*=?\s*)(["'])([^"']+)\2/m
	const match = content.match(pattern)
	if (!match) {
		throw new Error(
			'Could not find applicationId declaration in android/app/build.gradle(.kts)',
		)
	}
	if (match[3] === SPOOFED_APPLICATION_ID) {
		return { content, changed: false }
	}
	const updated = content.replace(pattern, `$1$2${SPOOFED_APPLICATION_ID}$2`)
	return { content: updated, changed: true }
}

export function transformMediaSessionManager(content: string): {
	content: string
	changed: boolean
} {
	let updated = content

	// Ensure refreshStandardButtons also refreshes available commands so Media3 legacy
	// controllers immediately re-read sessionPlayer.getAvailableCommands().
	updated = updated.replace(
		/fun refreshStandardButtons\(\)\s*\{\s*\n(\s*)if \(currentStandardButtons\(\) != standardButtons\) updateMediaButtonPreferences\(\)\s*\n\s*\}/,
		(_, indent: string) =>
			[
				'fun refreshStandardButtons() {',
				`${indent}if (currentStandardButtons() != standardButtons) {`,
				`${indent}    refreshAvailableCommands()`,
				`${indent}    updateMediaButtonPreferences()`,
				`${indent}}`,
				'    }',
			].join('\n'),
	)

	const hasSlotOverrides =
		updated.includes('CommandButton.SLOT_BACK') ||
		updated.includes('CommandButton.SLOT_FORWARD')

	if (!hasSlotOverrides) {
		return { content: updated, changed: updated !== content }
	}

	// Remove previousTrackButton() / nextTrackButton() from mediaButtonPreferences so Media3's
	// MediaSessionLegacyStub does not mask out ACTION_SKIP_TO_PREVIOUS / ACTION_SKIP_TO_NEXT.
	updated = updated.replace(
		/^[ \t]*val navigation = listOfNotNull\([^\n]*previousTrackButton\(\)[^\n]*nextTrackButton\(\)[^\n]*\)\n/m,
		'',
	)
	updated = updated.replace(
		/session\.setMediaButtonPreferences\(\s*navigation\s*\+\s*/,
		'session.setMediaButtonPreferences(',
	)
	updated = updated.replace(
		/session\.setMediaButtonPreferences\(\s*listOf\(previousTrackButton\(\),\s*nextTrackButton\(\)\)\s*\+\s*/m,
		'session.setMediaButtonPreferences(\n            ',
	)

	// Remove now-unused helper functions that referenced SLOT_BACK / SLOT_FORWARD.
	updated = updated.replace(
		/\n[ \t]*private fun previousTrackButton\(\): CommandButton =[\s\S]*?\.build\(\)\n/,
		'\n',
	)
	updated = updated.replace(
		/\n[ \t]*private fun nextTrackButton\(\): CommandButton =[\s\S]*?\.build\(\)\n/,
		'\n',
	)

	if (
		updated.includes('CommandButton.SLOT_BACK') ||
		updated.includes('CommandButton.SLOT_FORWARD')
	) {
		throw new Error(
			'MediaSessionManager.kt still contains SLOT_BACK/SLOT_FORWARD after patching; upstream layout changed and needs manual review',
		)
	}
	if (!updated.includes('session.setMediaButtonPreferences(')) {
		throw new Error('MediaSessionManager.kt lost session.setMediaButtonPreferences call')
	}

	return { content: updated, changed: updated !== content }
}

const FORWARDING_COMMANDS_OVERRIDE = `                override fun hasPreviousMediaItem(): Boolean =
                    trackPlayerCore?.canSkipToPreviousOnQueue() ?: super.hasPreviousMediaItem()

                override fun hasNextMediaItem(): Boolean =
                    trackPlayerCore?.canSkipToNextOnQueue() ?: super.hasNextMediaItem()

                override fun isCommandAvailable(command: Int): Boolean =
                    when (command) {
                        COMMAND_SEEK_TO_PREVIOUS,
                        COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                        -> trackPlayerCore?.canSkipToPreviousOnQueue() ?: super.isCommandAvailable(command)

                        COMMAND_SEEK_TO_NEXT,
                        COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                        -> trackPlayerCore?.canSkipToNextOnQueue() ?: super.isCommandAvailable(command)

                        else -> super.isCommandAvailable(command)
                    }

                override fun getAvailableCommands(): Player.Commands {
                    val base = super.getAvailableCommands()
                    val core = trackPlayerCore ?: return base
                    val canPrev = core.canSkipToPreviousOnQueue()
                    val canNext = core.canSkipToNextOnQueue()
                    return base
                        .buildUpon()
                        .apply {
                            if (canPrev) {
                                add(COMMAND_SEEK_TO_PREVIOUS)
                                add(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                            } else {
                                remove(COMMAND_SEEK_TO_PREVIOUS)
                                remove(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                            }
                            if (canNext) {
                                add(COMMAND_SEEK_TO_NEXT)
                                add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                            } else {
                                remove(COMMAND_SEEK_TO_NEXT)
                                remove(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                            }
                        }.build()
                }

`

export function transformPlaybackService(content: string): { content: string; changed: boolean } {
	if (content.includes('override fun getAvailableCommands(): Player.Commands')) {
		return { content, changed: false }
	}

	let updated = content

	for (const fn of ['canSkipToNextOnQueue', 'canSkipToPreviousOnQueue']) {
		const importLine = `import com.margelo.nitro.nitroplayer.core.${fn}`
		if (!updated.includes(importLine)) {
			const anchor = 'import com.margelo.nitro.nitroplayer.core.skipToNextOnQueue'
			if (!updated.includes(anchor)) {
				throw new Error(
					`PlaybackService.kt missing expected import anchor (${anchor}); upstream changed and needs manual review`,
				)
			}
			updated = updated.replace(anchor, `${importLine}\n${anchor}`)
		}
	}

	const seekAnchor = /^([ \t]*)override fun seekToPrevious\(\)/m
	if (!seekAnchor.test(updated)) {
		throw new Error(
			'PlaybackService.kt missing override fun seekToPrevious() in ForwardingPlayer; upstream changed and needs manual review',
		)
	}

	updated = updated.replace(seekAnchor, `${FORWARDING_COMMANDS_OVERRIDE}$&`)

	if (
		!updated.includes('override fun getAvailableCommands(): Player.Commands') ||
		!updated.includes('override fun isCommandAvailable(command: Int): Boolean')
	) {
		throw new Error('PlaybackService.kt patch verification failed')
	}

	return { content: updated, changed: updated !== content }
}

function resolveGradleFile(rootDir: string): string {
	for (const rel of ['android/app/build.gradle.kts', 'android/app/build.gradle']) {
		const full = path.join(rootDir, rel)
		if (fs.existsSync(full)) return full
	}
	throw new Error(`Could not find android/app/build.gradle(.kts) under ${rootDir}`)
}

function resolveNitroPlayerFile(rootDir: string, relativePath: string): string {
	const pkgDir = path.join(rootDir, 'node_modules/nitro-ui-player')
	if (!fs.existsSync(pkgDir)) {
		throw new Error(
			`node_modules/nitro-ui-player not found under ${rootDir} (run bun install first)`,
		)
	}
	const realPkgDir = fs.realpathSync(pkgDir)
	const target = path.join(realPkgDir, relativePath)
	if (!fs.existsSync(target)) {
		throw new Error(`Expected file not found in nitro-ui-player: ${target}`)
	}
	return target
}

export function applyPreInstallPatches(rootDir: string) {
	const gradleFile = resolveGradleFile(rootDir)
	const original = fs.readFileSync(gradleFile, 'utf8')
	const { content, changed } = transformBuildGradle(original)
	if (changed) {
		fs.writeFileSync(gradleFile, content, 'utf8')
		console.log(`[xiaomi] Updated applicationId -> ${SPOOFED_APPLICATION_ID} in ${gradleFile}`)
	} else {
		console.log(`[xiaomi] applicationId already ${SPOOFED_APPLICATION_ID} in ${gradleFile}`)
	}
}

export function applyPostInstallPatches(rootDir: string) {
	const mediaSessionFile = resolveNitroPlayerFile(
		rootDir,
		'android/src/main/java/com/margelo/nitro/nitroplayer/media/MediaSessionManager.kt',
	)
	const mediaSessionOrig = fs.readFileSync(mediaSessionFile, 'utf8')
	const mediaSessionRes = transformMediaSessionManager(mediaSessionOrig)
	if (mediaSessionRes.changed) {
		fs.writeFileSync(mediaSessionFile, mediaSessionRes.content, 'utf8')
		console.log(`[xiaomi] Patched MediaSessionManager.kt (${mediaSessionFile})`)
	} else {
		console.log(`[xiaomi] MediaSessionManager.kt already patched (${mediaSessionFile})`)
	}

	const playbackServiceFile = resolveNitroPlayerFile(
		rootDir,
		'android/src/main/java/com/margelo/nitro/nitroplayer/media/PlaybackService.kt',
	)
	const playbackServiceOrig = fs.readFileSync(playbackServiceFile, 'utf8')
	const playbackServiceRes = transformPlaybackService(playbackServiceOrig)
	if (playbackServiceRes.changed) {
		fs.writeFileSync(playbackServiceFile, playbackServiceRes.content, 'utf8')
		console.log(`[xiaomi] Patched PlaybackService.kt (${playbackServiceFile})`)
	} else {
		console.log(`[xiaomi] PlaybackService.kt already patched (${playbackServiceFile})`)
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2)
	const preOnly = args.includes('--pre-install')
	const postOnly = args.includes('--post-install')
	const dirArg = args.find((a) => !a.startsWith('--'))
	const rootDir = path.resolve(dirArg ?? process.cwd())

	if (!postOnly) applyPreInstallPatches(rootDir)
	if (!preOnly) applyPostInstallPatches(rootDir)
}
