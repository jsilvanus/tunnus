import { describe, it, expect } from 'vitest';
import { profileCard, DIRECTORY_SCOPE } from '../src/web/directory.js';
import {
  serviceScopeList,
  isServiceScope,
  serviceScopesOf,
  configureServiceScopes,
} from '../src/oidc/serviceScopes.js';

describe('directory profile card', () => {
  const id = '6f1c2b3a-1111-4222-8333-444455556666';

  it('builds the photo URL only when a photo exists', () => {
    const withPhoto = profileCard('https://id.example/', {
      id,
      email: 'a@example.org',
      display_name: 'Anna',
      title: 'Kanttori',
      phone_number: '+358401234567',
      profile_photo_id: 'p1',
      profile_photo_mime: 'image/png',
    });
    expect(withPhoto).toEqual({
      sub: id,
      name: 'Anna',
      title: 'Kanttori',
      picture: 'https://id.example/profile-photo/p1',
      phone_number: '+358401234567',
      email: 'a@example.org',
    });
    const without = profileCard('https://id.example', {
      id,
      email: 'a@example.org',
      display_name: 'Anna',
    });
    expect(without.picture).toBeNull();
    expect(without.title).toBeNull();
  });
});

describe('directory:read service scope', () => {
  it('is a registered service scope', () => {
    configureServiceScopes();
    expect(serviceScopeList()).toContain(DIRECTORY_SCOPE);
    expect(isServiceScope(DIRECTORY_SCOPE)).toBe(true);
    expect(serviceScopesOf({ scope: 'directory:read openid' })).toEqual([DIRECTORY_SCOPE]);
  });
});
