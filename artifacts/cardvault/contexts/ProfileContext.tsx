import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ProfileType, UserProfile } from '@/types/card';

const PROFILE_KEY = '@nascard:profile';

const defaultProfile: UserProfile = {
  displayName: '',
  email: '',
  phone: '',
  activeProfile: 'personal',
  hasCompletedOnboarding: false,
  appLockEnabled: false,
  notificationsEnabled: false,
};

interface ProfileContextValue {
  profile: UserProfile;
  setActiveProfile: (p: ProfileType) => void;
  updateProfile: (updates: Partial<UserProfile>) => void;
  completeOnboarding: (displayName: string, email: string) => void;
  isLoading: boolean;
}

const ProfileContext = createContext<ProfileContextValue>({} as ProfileContextValue);

export function ProfileProvider({ children }: { children: React.ReactNode }) {
  const [profile, setProfile] = useState<UserProfile>(defaultProfile);
  const [isLoading, setIsLoading] = useState(true);
  // Latest profile, updated synchronously. Updates computed from a stale
  // render closure used to overwrite each other (e.g. onboarding wrote the
  // PIN, then a later update built from the pre-PIN profile erased it).
  const profileRef = useRef<UserProfile>(defaultProfile);

  const applyProfile = useCallback((next: UserProfile) => {
    profileRef.current = next;
    setProfile(next);
    AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(next)).catch((err) =>
      console.warn('[ProfileContext] Failed to persist profile:', err),
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    AsyncStorage.getItem(PROFILE_KEY)
      .then((raw) => {
        if (cancelled || !raw) return;
        try {
          const parsed = JSON.parse(raw);
          // Merge over defaults so fields added in newer builds exist, and
          // never let a partial stored profile drop the PIN/lock settings.
          const merged = { ...defaultProfile, ...parsed };
          profileRef.current = merged;
          setProfile(merged);
        } catch {
          console.warn('[ProfileContext] Corrupted profile data in storage, keeping defaults.');
        }
      })
      .catch((err) => console.warn('[ProfileContext] Failed to load profile:', err))
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const updateProfile = useCallback(
    (updates: Partial<UserProfile>) => {
      applyProfile({ ...profileRef.current, ...updates });
    },
    [applyProfile],
  );

  const setActiveProfile = useCallback(
    (p: ProfileType) => updateProfile({ activeProfile: p }),
    [updateProfile],
  );

  const completeOnboarding = useCallback(
    (displayName: string, email: string) =>
      updateProfile({ displayName, email, hasCompletedOnboarding: true }),
    [updateProfile],
  );

  return (
    <ProfileContext.Provider
      value={{ profile, setActiveProfile, updateProfile, completeOnboarding, isLoading }}
    >
      {children}
    </ProfileContext.Provider>
  );
}

export function useProfile() {
  return useContext(ProfileContext);
}
