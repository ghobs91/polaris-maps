const {
  withDangerousMod,
  withFinalizedMod,
  withInfoPlist,
  withXcodeProject,
} = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const PLUGIN_DIR = path.dirname(__filename);
const IOS_DIR = 'ios';
const NATIVE_SRC = path.join(PLUGIN_DIR, 'native');
const PBXPROJ_PATH = path.join(IOS_DIR, 'PolarisMaps.xcodeproj', 'project.pbxproj');

const NATIVE_FILES = [
  {
    src: path.join(NATIVE_SRC, 'PolarisMaps', 'PolarisCarPlay.swift'),
    dest: path.join(IOS_DIR, 'PolarisMaps', 'PolarisCarPlay.swift'),
  },
  {
    src: path.join(NATIVE_SRC, 'PolarisMaps', 'PolarisCarPlayMapView.swift'),
    dest: path.join(IOS_DIR, 'PolarisMaps', 'PolarisCarPlayMapView.swift'),
  },
  {
    src: path.join(NATIVE_SRC, 'PolarisMaps', 'CarPlaySceneDelegate.swift'),
    dest: path.join(IOS_DIR, 'PolarisMaps', 'CarPlaySceneDelegate.swift'),
  },
  {
    src: path.join(NATIVE_SRC, 'PolarisMaps', 'PolarisCarPlay-Bridging.m'),
    dest: path.join(IOS_DIR, 'PolarisMaps', 'PolarisCarPlay-Bridging.m'),
  },
];

const ENTITLEMENTS_FILES = [
  { name: 'PolarisMaps.Debug.entitlements', carplay: true },
  { name: 'PolarisMaps.entitlements', carplay: true },
  { name: 'PolarisMaps.SimulatorCarPlay.entitlements', carplay: false },
];

const CARPLAY_SCENE_ROLE = 'CPTemplateApplicationSceneSessionRoleApplication';
const CARPLAY_DASHBOARD_SCENE_ROLE = 'CPTemplateApplicationDashboardSceneSessionRoleApplication';
const CARPLAY_INSTRUMENT_CLUSTER_SCENE_ROLE =
  'CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication';
const SIMULATOR_ENTITLEMENTS_SETTING = 'CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]';
/**
 * The xcode lib writes build-setting keys verbatim, and a key carrying a
 * condition (`CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]`) is only valid
 * pbxproj when it is quoted. Unquoted, the serialized project cannot be parsed
 * again — which aborted `expo prebuild` in the very next mod that read it.
 */
const SIMULATOR_ENTITLEMENTS_KEY = '"CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]"';
const SIGNATURE_WORKAROUND_PHASE = 'Remove signature files (Xcode workaround)';

function copyFiles() {
  for (const { src, dest } of NATIVE_FILES) {
    if (!fs.existsSync(src)) {
      console.warn('[withCarPlay] Source file not found: ' + src);
      continue;
    }
    const destDir = path.dirname(dest);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    fs.copyFileSync(src, dest);
    console.log('[withCarPlay] Copied ' + src + ' → ' + dest);
  }
}

const KVSTORE_KEY = 'com.apple.developer.ubiquity-kvstore-identifier';
const CARPLAY_KEY = 'com.apple.developer.carplay-maps';

/**
 * Parses the top-level keys of an entitlements plist. Values are kept as raw
 * XML fragments so booleans, strings and arrays round-trip unchanged.
 */
function parseEntitlements(xml) {
  const entries = new Map();
  if (!xml) return entries;
  const dict = xml.match(/<dict>([\s\S]*)<\/dict>/);
  if (!dict) return entries;
  const entryPattern =
    /<key>([^<]+)<\/key>\s*(<true\s*\/>|<false\s*\/>|<string>[\s\S]*?<\/string>|<array>[\s\S]*?<\/array>)/g;
  let match;
  while ((match = entryPattern.exec(dict[1])) !== null) {
    entries.set(match[1], match[2]);
  }
  return entries;
}

function serializeEntitlements(entries) {
  const body = [...entries].map(([key, value]) => `    <key>${key}</key>\n    ${value}`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
${body}
  </dict>
</plist>
`;
}

/**
 * Merges the CarPlay entitlements into an existing entitlements file instead of
 * replacing it. This plugin runs as a dangerous mod, i.e. after the base mods
 * of `withUniversalLinks` (associated-domains) and `withCloudStore`
 * (ubiquity-container-identifiers), so a blanket rewrite silently dropped both
 * capabilities — most visibly the iCloud container, which made the shipped
 * build advertise iCloud Drive sync in Settings while
 * `FileManager.default.ubiquityIdentityToken` stayed nil.
 */
function mergeEntitlements(existingXml, { carplay }) {
  const entries = parseEntitlements(existingXml);
  if (!entries.has(KVSTORE_KEY)) {
    entries.set(KVSTORE_KEY, '<string>$(TeamIdentifierPrefix)$(CFBundleIdentifier)</string>');
  }
  if (carplay) {
    entries.set(CARPLAY_KEY, '<true/>');
  } else {
    entries.delete(CARPLAY_KEY);
  }
  return serializeEntitlements(entries);
}

function writeEntitlementsFiles() {
  // Device builds (Debug and Release) carry com.apple.developer.carplay-maps.
  // This App ID holds Apple's "CarPlay Navigation" capability, which Apple
  // provisions as the carplay-maps entitlement — a freshly generated App Store
  // profile for com.polarismaps.app contains carplay-maps, NOT
  // carplay-navigation, so requesting the latter fails code signing with
  // "Entitlement ... not found and could not be included in profile".
  // Simulator entitlements stay clean because simulator re-signing merges the
  // CarPlay keys ad-hoc in scripts/resign-carplay-simulator-app.sh.
  for (const { name, carplay } of ENTITLEMENTS_FILES) {
    const dest = path.join(IOS_DIR, 'PolarisMaps', name);
    const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
    fs.writeFileSync(dest, mergeEntitlements(existing, { carplay }));
    console.log('[withCarPlay] Wrote ' + dest);
  }
}

function registerNativeFiles(project) {
  const groupUuid = project.findPBXGroupKey({ name: 'PolarisMaps' });
  const mainTarget = project.getFirstTarget();

  for (const { dest } of NATIVE_FILES) {
    const relativePath = dest.replace(/^ios\//, '');
    const fileName = path.basename(dest);

    if (project.hasFile(relativePath)) {
      continue;
    }

    const file = project.addSourceFile(relativePath, { target: mainTarget.uuid }, groupUuid);
    if (file) {
      console.log('[withCarPlay] Registered ' + fileName + ' in Xcode project');
    } else {
      console.warn('[withCarPlay] Failed to register ' + fileName);
    }
  }
}

/**
 * The app target's Debug/Release configuration UUIDs.
 *
 * Scoping matters: the Live Activity extension target is generated with the
 * same configuration *names*, and applying the app's entitlements to it made
 * the extension inherit carplay-maps and the iCloud container, which no
 * extension profile can grant — the device build failed to sign.
 */
function appTargetConfigurationIds(project) {
  const objects = project.hash.project.objects;
  const targets = objects.PBXNativeTarget || {};
  for (const [key, target] of Object.entries(targets)) {
    if (key.endsWith('_comment') || !target || !target.buildConfigurationList) continue;
    const isExtension = target.productType && String(target.productType).includes('app-extension');
    const name = String(target.name || '');
    if (isExtension || (name && name !== 'PolarisMaps')) continue;
    const list =
      objects.XCConfigurationList && objects.XCConfigurationList[target.buildConfigurationList];
    if (!list || !Array.isArray(list.buildConfigurations)) continue;
    return new Set(list.buildConfigurations.map((entry) => entry.value));
  }
  return null;
}

function applyBuildSettings(project) {
  const section = project.pbxXCBuildConfigurationSection();
  const appConfigIds = appTargetConfigurationIds(project);
  for (const [key, config] of Object.entries(section)) {
    if (key.endsWith('_comment') || !config || !config.name) continue;
    if (appConfigIds && !appConfigIds.has(key)) continue;
    const settings = config.buildSettings;

    if (config.name === 'Debug') {
      settings.CODE_SIGN_ENTITLEMENTS = '"PolarisMaps/PolarisMaps.Debug.entitlements"';
    }
    if (config.name === 'Release') {
      settings.CODE_SIGN_ENTITLEMENTS = '"PolarisMaps/PolarisMaps.entitlements"';
    }
    delete settings[SIMULATOR_ENTITLEMENTS_SETTING];
    settings[SIMULATOR_ENTITLEMENTS_KEY] = 'PolarisMaps/PolarisMaps.SimulatorCarPlay.entitlements';
  }
}

function ensureSignatureWorkaroundPhaseExists(project) {
  const objects = project.hash.project.objects;
  const phases = objects.PBXShellScriptBuildPhase || {};
  for (const [key, value] of Object.entries(phases)) {
    if (key.endsWith('_comment') || !value || value.isa !== 'PBXShellScriptBuildPhase') {
      continue;
    }
    if (
      value.name === SIGNATURE_WORKAROUND_PHASE ||
      (typeof value.shellScript === 'string' &&
        value.shellScript.includes(SIGNATURE_WORKAROUND_PHASE))
    ) {
      return;
    }
  }

  // No phase yet (fresh prebuild): create one covering both workarounds.
  const uuid = project.generateUuid();
  objects.PBXShellScriptBuildPhase[uuid] = {
    isa: 'PBXShellScriptBuildPhase',
    buildActionMask: 2147483647,
    files: [],
    inputPaths: [],
    name: SIGNATURE_WORKAROUND_PHASE,
    outputPaths: [],
    runOnlyForDeploymentPostprocessing: 0,
    shellPath: '/bin/sh',
    shellScript:
      '\n          echo "Remove signature files (Xcode workaround)";\n' +
      '          rm -rf "$CONFIGURATION_BUILD_DIR/MapLibre.xcframework-ios.signature";\n' +
      '          rm -f "$TARGET_BUILD_DIR/app-Simulated.xcent";\n        ',
  };
  objects.PBXShellScriptBuildPhase[uuid + '_comment'] = SIGNATURE_WORKAROUND_PHASE;

  const mainTarget = project.getFirstTarget();
  const targetEntry = objects.PBXNativeTarget[mainTarget.uuid];
  targetEntry.buildPhases.push({
    value: uuid,
    comment: SIGNATURE_WORKAROUND_PHASE,
  });
  console.log('[withCarPlay] Added signature-workaround script phase');
}

/**
 * Runs after the pbxproj is serialized. The xcode lib keeps escaped quotes in
 * parsed shell scripts, so text-level edits are the reliable way to extend an
 * existing script phase. Ensures:
 * - simulator CODE_SIGN_ENTITLEMENTS uses the canonical quoted-key form
 * - the signature-workaround phase also removes app-Simulated.xcent
 */
function normalizePbxprojText() {
  if (!fs.existsSync(PBXPROJ_PATH)) return;
  let content = fs.readFileSync(PBXPROJ_PATH, 'utf8');
  const original = content;

  // Canonical form: quoted key (a condition makes the bare key invalid
  // pbxproj) with a bare value. Covers both historical spellings.
  content = content.replace(
    /^(\s*)"?CODE_SIGN_ENTITLEMENTS\[sdk=iphonesimulator\*\]"? = "?([^";\n]+)"?;$/gm,
    '$1"CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]" = $2;',
  );

  const signatureRm = 'rm -rf \\"$CONFIGURATION_BUILD_DIR/MapLibre.xcframework-ios.signature\\";';
  const xcentRm = '\n          rm -f \\"$TARGET_BUILD_DIR/app-Simulated.xcent\\";';
  if (content.includes(signatureRm) && !content.includes('app-Simulated.xcent')) {
    content = content.replace(signatureRm, signatureRm + xcentRm);
  }

  if (content !== original) {
    fs.writeFileSync(PBXPROJ_PATH, content);
    console.log('[withCarPlay] Normalized project.pbxproj');
  }
}

function modifyXcodeProject(project) {
  registerNativeFiles(project);
  applyBuildSettings(project);
  ensureSignatureWorkaroundPhaseExists(project);
}

function withCarPlay(config) {
  config = withDangerousMod(config, [
    'ios',
    (cfg) => {
      copyFiles();
      writeEntitlementsFiles();
      return cfg;
    },
  ]);

  config = withXcodeProject(config, (cfg) => {
    modifyXcodeProject(cfg.modResults);
    return cfg;
  });

  config = withInfoPlist(config, (cfg) => {
    cfg.modResults.UISupportsCarPlay = true;
    const manifest = cfg.modResults.UIApplicationSceneManifest ?? {};
    // The phone UI and the CarPlay template scene are alive at the same time,
    // so multiple scenes must be enabled or iOS never connects the CarPlay
    // scene on a real head unit.
    manifest.UIApplicationSupportsMultipleScenes = true;
    // Apple requires this opt-in for a navigation app's map and maneuvers to
    // appear in the CarPlay Dashboard split view ("Displaying Content in
    // CarPlay"); without it the Dashboard keeps showing Apple Maps.
    manifest.CPSupportsDashboardNavigationScene = true;
    manifest.UISceneConfigurations = manifest.UISceneConfigurations ?? {};
    // Keep the phone scene if withSceneLifecycle (or Expo defaults) defined it.
    manifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication = manifest
      .UISceneConfigurations.UIWindowSceneSessionRoleApplication ?? [
      {
        UISceneConfigurationName: 'Default Configuration',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
      },
    ];
    // Apple requires the CarPlay entry to name the scene class explicitly —
    // without CPTemplateApplicationScene UIKit never creates a template scene
    // and the app is invisible in CarPlay.
    manifest.UISceneConfigurations[CARPLAY_SCENE_ROLE] = [
      {
        UISceneClassName: 'CPTemplateApplicationScene',
        UISceneConfigurationName: 'CarPlayTemplateScene',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).CarPlaySceneDelegate',
      },
    ];
    // Dashboard widget (iOS 13.4+) and instrument cluster (iOS 15.4+). Both are
    // optional CarPlay surfaces; the delegates live in CarPlaySceneDelegate.swift.
    manifest.UISceneConfigurations[CARPLAY_DASHBOARD_SCENE_ROLE] = [
      {
        UISceneClassName: 'CPTemplateApplicationDashboardScene',
        UISceneConfigurationName: 'CarPlayDashboardScene',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).CarPlayDashboardSceneDelegate',
      },
    ];
    manifest.UISceneConfigurations[CARPLAY_INSTRUMENT_CLUSTER_SCENE_ROLE] = [
      {
        UISceneClassName: 'CPTemplateApplicationInstrumentClusterScene',
        UISceneConfigurationName: 'CarPlayInstrumentClusterScene',
        UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).CarPlayInstrumentClusterSceneDelegate',
      },
    ];
    cfg.modResults.UIApplicationSceneManifest = manifest;
    return cfg;
  });

  // Runs after the pbxproj has been serialized; normalizes the simulator
  // CODE_SIGN_ENTITLEMENTS line to the canonical quoted-key form pinned by
  // __tests__/unit/carPlayXcodeConfig.test.ts.
  config = withFinalizedMod(config, [
    'ios',
    (cfg) => {
      normalizePbxprojText();
      return cfg;
    },
  ]);

  return config;
}

module.exports = withCarPlay;
// Exposed for the entitlements-merge regression test.
module.exports.mergeEntitlements = mergeEntitlements;
module.exports.parseEntitlements = parseEntitlements;
