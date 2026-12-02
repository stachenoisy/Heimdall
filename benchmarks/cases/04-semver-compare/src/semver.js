const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version) {
  if (typeof version !== "string") {
    throw new TypeError("Version must be a string");
  }
  const match = SEMVER_REGEX.exec(version.trim());
  if (!match) {
    throw new TypeError(`Invalid semver string: "${version}"`);
  }
  return {
    major: Number(match[1]),
    minor: match[2],
    patch: match[3],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareCoreField(left, right) {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function comparePrerelease(aParts, bParts) {
  if (aParts.length === 0 && bParts.length === 0) {
    return 0;
  }
  if (aParts.length === 0) {
    return -1;
  }
  if (bParts.length === 0) {
    return 1;
  }

  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const aPart = aParts[i];
    const bPart = bParts[i];
    if (aPart === undefined) {
      return -1;
    }
    if (bPart === undefined) {
      return 1;
    }
    if (aPart === bPart) {
      continue;
    }
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);

  const majorCmp = compareCoreField(parsedA.major, parsedB.major);
  if (majorCmp !== 0) {
    return majorCmp;
  }

  const minorCmp = compareCoreField(parsedA.minor, parsedB.minor);
  if (minorCmp !== 0) {
    return minorCmp;
  }

  const patchCmp = compareCoreField(parsedA.patch, parsedB.patch);
  if (patchCmp !== 0) {
    return patchCmp;
  }

  return comparePrerelease(parsedA.prerelease, parsedB.prerelease);
}
