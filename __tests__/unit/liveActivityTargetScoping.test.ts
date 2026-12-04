/* eslint-disable @typescript-eslint/no-require-imports -- the config plugin is plain CommonJS. */
/**
 * The Live Activity extension's `@main` bundle must never be compiled into the
 * app target: two `@main` types in one module is a hard Swift error
 * ("'main' attribute can only apply to one type in a module"), and the first
 * device build after adding the extension failed exactly that way.
 */

type Obj = Record<string, unknown>;
type Objects = Record<string, Record<string, Obj>>;

function buildFixture(): {
  project: { hash: { project: { objects: Objects } }; generateUuid: () => string };
  objects: Objects;
} {
  const objects: Objects = {
    PBXNativeTarget: {
      APP_TARGET: {
        name: 'PolarisMaps',
        productType: '"com.apple.product-type.application"',
        buildPhases: [{ value: 'APP_SOURCES' }, { value: 'APP_FRAMEWORKS' }],
      },
      EXT_TARGET: {
        name: '"PolarisMapsLiveActivity"',
        productType: '"com.apple.product-type.app-extension"',
        buildPhases: [{ value: 'EXT_SOURCES' }],
      },
    },
    PBXSourcesBuildPhase: {
      APP_SOURCES: {
        isa: 'PBXSourcesBuildPhase',
        files: [
          { value: 'BF_APP', comment: 'AppDelegate.swift in Sources' },
          { value: 'BF_EXT_BUNDLE', comment: 'PolarisMapsLiveActivityBundle.swift in Sources' },
          { value: 'BF_EXT_NAV', comment: 'NavigationLiveActivity.swift in Sources' },
        ],
      },
      EXT_SOURCES: { isa: 'PBXSourcesBuildPhase', files: [] },
    },
    PBXBuildFile: {
      BF_APP: { isa: 'PBXBuildFile', fileRef: 'REF_APP' },
      BF_EXT_BUNDLE: { isa: 'PBXBuildFile', fileRef: 'REF_EXT_BUNDLE' },
      BF_EXT_NAV: { isa: 'PBXBuildFile', fileRef: 'REF_EXT_NAV' },
    },
    PBXFileReference: {
      REF_APP: { path: 'PolarisMaps/AppDelegate.swift' },
      REF_EXT_BUNDLE: { path: 'PolarisMapsLiveActivity/PolarisMapsLiveActivityBundle.swift' },
      REF_EXT_NAV: { path: 'PolarisMapsLiveActivity/NavigationLiveActivity.swift' },
      REF_EXT_DL: { path: 'PolarisMapsLiveActivity/DownloadLiveActivity.swift' },
    },
  };
  let counter = 0;
  return {
    objects,
    project: {
      hash: { project: { objects } },
      generateUuid: () => `GENERATED_${++counter}`,
    },
  };
}

describe('Live Activity target scoping', () => {
  it('moves extension sources out of the app target', () => {
    const { project, objects } = buildFixture();
    const { scopeExtensionSources } = require('../../plugins/withLiveActivities.js') as {
      scopeExtensionSources: (project: unknown) => void;
    };

    scopeExtensionSources(project);

    const appFiles = (objects.PBXSourcesBuildPhase.APP_SOURCES.files as { value: string }[]).map(
      (entry) => entry.value,
    );
    const extFiles = (objects.PBXSourcesBuildPhase.EXT_SOURCES.files as { value: string }[]).map(
      (entry) => entry.value,
    );

    expect(appFiles).toEqual(['BF_APP']);
    // Both strays moved over, and the third extension file is registered.
    const extPaths = extFiles.map((uuid) => {
      const buildFile = objects.PBXBuildFile[uuid] as { fileRef: string };
      return (objects.PBXFileReference[buildFile.fileRef] as { path: string }).path;
    });
    expect(extPaths).toEqual([
      'PolarisMapsLiveActivity/NavigationLiveActivity.swift',
      'PolarisMapsLiveActivity/DownloadLiveActivity.swift',
      'PolarisMapsLiveActivity/PolarisMapsLiveActivityBundle.swift',
    ]);
  });

  it('is idempotent', () => {
    const { project, objects } = buildFixture();
    const { scopeExtensionSources } = require('../../plugins/withLiveActivities.js') as {
      scopeExtensionSources: (project: unknown) => void;
    };

    scopeExtensionSources(project);
    const firstPass = (objects.PBXSourcesBuildPhase.EXT_SOURCES.files as unknown[]).length;
    scopeExtensionSources(project);

    expect((objects.PBXSourcesBuildPhase.EXT_SOURCES.files as unknown[]).length).toBe(firstPass);
    expect((objects.PBXSourcesBuildPhase.APP_SOURCES.files as unknown[]).length).toBe(1);
  });
});
