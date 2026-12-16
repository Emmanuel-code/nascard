import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';

export interface SignUpResult {
  // True when Supabase created the account but returned no session: the
  // user must confirm their email before they can sign in. The UI must
  // say so instead of pretending they are signed in.
  needsEmailConfirmation: boolean;
  email: string;
}

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  // Supabase JWT for Authorization: Bearer headers on API calls. Null when
  // signed out or Supabase is not configured in this build.
  accessToken: string | null;
  isLoading: boolean;
  signUp: (email: string, password: string) => Promise<SignUpResult>;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  resendConfirmation: (email: string) => Promise<void>;
  isConfigured: boolean;
}

const AuthContext = createContext<AuthContextValue>({} as AuthContextValue);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!isSupabaseConfigured) {
      setIsLoading(false);
      return;
    }

    // Load initial session from AsyncStorage (works offline)
    supabase.auth
      .getSession()
      .then(({ data }) => {
        setSession(data?.session ?? null);
        setUser(data?.session?.user ?? null);
      })
      .catch((err) => {
        console.warn('[AuthContext] getSession fallback silent error:', err);
      })
      .finally(() => {
        setIsLoading(false);
      });

    // Listen for auth state changes (sign in / sign out)
    try {
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((_event, session) => {
        setSession(session);
        setUser(session?.user ?? null);
      });

      return () => subscription.unsubscribe();
    } catch (err) {
      console.warn('[AuthContext] onAuthStateChange subscription error:', err);
    }
  }, []);

  const signUp = useCallback(async (email: string, password: string): Promise<SignUpResult> => {
    if (!isSupabaseConfigured) {
      throw new Error('Cloud accounts are not available in this build, so no account was created.');
    }
    const cleanEmail = email.trim().toLowerCase();
    const { data, error } = await supabase.auth.signUp({ email: cleanEmail, password });
    if (error) throw new Error(error.message);
    // No session back = email confirmation is required before sign-in.
    // (Supabase also returns a user with no identities when the email is
    // already registered; treat that the same — check inbox / sign in —
    // rather than claiming a fresh signed-in account.)
    const alreadyRegistered =
      !!data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0;
    return {
      needsEmailConfirmation: !data?.session || alreadyRegistered,
      email: cleanEmail,
    };
  }, []);

  const resendConfirmation = useCallback(async (email: string) => {
    if (!isSupabaseConfigured) {
      throw new Error('Cloud accounts are not available in this build.');
    }
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: email.trim().toLowerCase(),
    });
    if (error) throw new Error(error.message);
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    if (!isSupabaseConfigured) {
      throw new Error('Cloud accounts are not available in this build, so you were not signed in.');
    }
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message);
  }, []);

  const signOut = useCallback(async () => {
    if (!isSupabaseConfigured) {
      setUser(null);
      setSession(null);
      return;
    }
    const { error } = await supabase.auth.signOut();
    if (error) throw new Error(error.message);
    setUser(null);
    setSession(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, session, accessToken: session?.access_token ?? null, isLoading, signUp, signIn, signOut, resendConfirmation, isConfigured: isSupabaseConfigured }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
