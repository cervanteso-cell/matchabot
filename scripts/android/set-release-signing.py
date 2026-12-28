#!/usr/bin/env python3
"""Pointe la signature release d'Android vers le keystore Matcha fourni par le CI.

Usage : set-android-release-signing.py <chemin du keystore>

Le keystore et ses mots de passe ne sont jamais dans le depot : le fichier arrive
par secret, et Gradle lit les mots de passe dans l'environnement du runner.
"""
from __future__ import annotations

import sys
from pathlib import Path

keystore = sys.argv[1]
gradle = Path("apps/mobile/android/app/build.gradle")
text = gradle.read_text()

if "matchabotRelease" not in text:
    config = (
        "        matchabotRelease {\n"
        f"            storeFile file('{keystore}')\n"
        "            storePassword System.getenv('ANDROID_KEYSTORE_PASSWORD')\n"
        "            keyAlias System.getenv('ANDROID_KEY_ALIAS')\n"
        "            keyPassword System.getenv('ANDROID_KEY_PASSWORD')\n"
        "        }\n"
    )
    marker = "    signingConfigs {\n"
    if marker not in text:
        raise SystemExit("signingConfigs introuvable dans build.gradle")
    text = text.replace(marker, marker + config, 1)

# buildTypes.release : passer du keystore debug a la cle stable.
release_at = text.index("release {")
head, tail = text[:release_at], text[release_at:]
if "signingConfigs.matchabotRelease" not in tail:
    tail = tail.replace(
        "signingConfig signingConfigs.debug",
        "signingConfig signingConfigs.matchabotRelease",
        1,
    )
gradle.write_text(head + tail)
print("signature release configuree")
