import React, { useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

export default function GroupTab({
  data,
  me,
  dark,
  theme,
  onToggleDark,
  onInvite,
  onAcceptInvite,
  onReset,
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [inviteError, setInviteError] = useState('');
  const [sending, setSending] = useState(false);

  const submitInvite = async () => {
    setInviteError('');
    setSending(true);
    try {
      await onInvite({ name, email });
      setName('');
      setEmail('');
    } catch (err) {
      setInviteError(err.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <Text style={[styles.sectionTitle, { color: theme.muted }]}>
        MEMBERS ({data.members.length})
      </Text>
      {data.members.map((m) => (
        <View
          key={m.email}
          style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}
        >
          <View>
            <Text style={[styles.name, { color: theme.ink }]}>
              {m.name}{m.email === me.email ? ' (you)' : ''}
            </Text>
            <Text style={[styles.email, { color: theme.muted }]}>{m.email}</Text>
          </View>
          <Text style={[styles.role, { color: theme.muted }]}>{m.role}</Text>
        </View>
      ))}

      {data.invites.length > 0 ? (
        <>
          <Text style={[styles.sectionTitle, { color: theme.muted, marginTop: 16 }]}>
            PENDING INVITES ({data.invites.length})
          </Text>
          {data.invites.map((inv) => (
            <View
              key={inv.id}
              style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}
            >
              <View>
                <Text style={[styles.name, { color: theme.ink }]}>{inv.name}</Text>
                <Text style={[styles.email, { color: theme.muted }]}>{inv.email}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => onAcceptInvite(inv.id)}
                style={[styles.acceptBtn, { backgroundColor: theme.accentSoft }]}
              >
                <Text style={[styles.acceptText, { color: theme.accent }]}>Accept</Text>
              </Pressable>
            </View>
          ))}
        </>
      ) : null}

      <Text style={[styles.sectionTitle, { color: theme.muted, marginTop: 16 }]}>
        INVITE A MEMBER
      </Text>
      <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        {inviteError ? (
          <Text accessibilityRole="alert" style={[styles.error, { color: theme.danger }]}>
            {inviteError}
          </Text>
        ) : null}
        <TextInput
          placeholder="Name (optional)"
          placeholderTextColor={theme.muted}
          value={name}
          onChangeText={setName}
          style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.bg }]}
        />
        <TextInput
          placeholder="Email address"
          placeholderTextColor={theme.muted}
          keyboardType="email-address"
          autoCapitalize="none"
          value={email}
          onChangeText={setEmail}
          style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.bg }]}
        />
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            disabled={sending}
            onPress={submitInvite}
            style={[styles.inviteBtn, { backgroundColor: theme.accent, opacity: sending ? 0.6 : 1 }]}
          >
            <Text style={[styles.inviteText, { color: theme.accentInk }]}>
              {sending ? 'Sending…' : 'Send invite'}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={onReset}
            style={[styles.resetBtn, { backgroundColor: theme.danger }]}
          >
            <Text style={styles.resetText}>Reset demo data</Text>
          </Pressable>
        </View>
      </View>

      <Text style={[styles.sectionTitle, { color: theme.muted, marginTop: 16 }]}>
        PREFERENCES
      </Text>
      <View style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <Text style={[styles.name, { color: theme.ink }]}>Dark mode</Text>
        <Switch value={dark} onValueChange={onToggleDark} />
      </View>
      <View style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <Text style={[styles.name, { color: theme.ink }]}>Currency</Text>
        <Text style={[styles.role, { color: theme.muted }]}>USD ($)</Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginBottom: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  name: {
    fontSize: 14,
    fontWeight: '600',
  },
  email: {
    fontSize: 12,
    marginTop: 1,
  },
  role: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'capitalize',
  },
  acceptBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
  },
  acceptText: {
    fontSize: 12,
    fontWeight: '700',
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  error: {
    fontSize: 12,
    fontWeight: '500',
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  inviteBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
  },
  inviteText: {
    fontSize: 13,
    fontWeight: '700',
  },
  resetBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
  },
  resetText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
});
