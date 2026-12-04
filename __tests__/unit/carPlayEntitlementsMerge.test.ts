/**
 * The CarPlay config plugin rewrites the entitlements files after the other
 * plugins have merged theirs. It must merge, not overwrite: dropping the iCloud
 * container is what silently disabled iCloud sync (PolarisCloudStore gates on
 * ubiquityIdentityToken) and dropping associated-domains broke universal links.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { mergeEntitlements, parseEntitlements } = require('../../plugins/withCarPlay.js') as {
  mergeEntitlements: (existing: string, options: { carplay: boolean }) => string;
  parseEntitlements: (xml: string) => Map<string, string>;
};

const GENERATED = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.developer.associated-domains</key>
	<array>
		<string>applinks:app.polarismaps.app</string>
	</array>
	<key>com.apple.developer.carplay-maps</key>
	<true/>
	<key>com.apple.developer.ubiquity-container-identifiers</key>
	<array>
		<string>iCloud.com.polarismaps.app</string>
	</array>
	<key>com.apple.developer.ubiquity-kvstore-identifier</key>
	<string>$(TeamIdentifierPrefix)$(CFBundleIdentifier)</string>
</dict>
</plist>`;

const PLUGIN_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.developer.ubiquity-kvstore-identifier</key>
	<string>$(TeamIdentifierPrefix)$(CFBundleIdentifier)</string>
</dict>
</plist>`;

describe('withCarPlay mergeEntitlements', () => {
  it('keeps the iCloud container and universal links already in the file', () => {
    const merged = mergeEntitlements(GENERATED, { carplay: true });
    const entries = parseEntitlements(merged);

    expect(entries.get('com.apple.developer.ubiquity-container-identifiers')).toContain(
      'iCloud.com.polarismaps.app',
    );
    expect(entries.get('com.apple.developer.associated-domains')).toContain(
      'applinks:app.polarismaps.app',
    );
    expect(entries.get('com.apple.developer.ubiquity-kvstore-identifier')).toContain(
      '$(CFBundleIdentifier)',
    );
  });

  it('adds carplay-maps for the device builds and strips it for the simulator', () => {
    expect(
      parseEntitlements(mergeEntitlements(PLUGIN_TEMPLATE, { carplay: true })).has(
        'com.apple.developer.carplay-maps',
      ),
    ).toBe(true);
    expect(
      parseEntitlements(mergeEntitlements(GENERATED, { carplay: false })).has(
        'com.apple.developer.carplay-maps',
      ),
    ).toBe(false);
  });

  it('supplies the keychain group when the file has no entitlements yet', () => {
    const entries = parseEntitlements(mergeEntitlements(PLUGIN_TEMPLATE, { carplay: false }));

    expect(entries.get('com.apple.developer.ubiquity-kvstore-identifier')).toContain(
      '$(TeamIdentifierPrefix)$(CFBundleIdentifier)',
    );
  });

  it('preserves unrelated entitlements verbatim', () => {
    const withExtra = GENERATED.replace(
      '<key>com.apple.developer.carplay-maps</key>',
      '<key>aps-environment</key>\n\t<string>production</string>\n\t<key>com.apple.developer.carplay-maps</key>',
    );

    expect(
      parseEntitlements(mergeEntitlements(withExtra, { carplay: true })).get('aps-environment'),
    ).toContain('production');
  });
});
