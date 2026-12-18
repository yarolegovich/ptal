import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  acceptInvite,
  createExpense,
  currentUser,
  fetchState,
  removeExpense,
  resetDemoData,
  sendInvite,
  settleTransfer,
} from './api.js';
import BalancesTab from './components/BalancesTab.jsx';
import ExpensesTab from './components/ExpensesTab.jsx';
import GroupTab from './components/GroupTab.jsx';
import TabBar from './components/TabBar.jsx';
import { DARK_THEME, LIGHT_THEME } from './theme.js';

export default function App() {
  const [tab, setTab] = useState('expenses');
  const [dark, setDark] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [settlingKey, setSettlingKey] = useState(null);

  const user = currentUser();
  const theme = dark ? DARK_THEME : LIGHT_THEME;

  const load = useCallback(async () => {
    setError('');
    try {
      const next = await fetchState();
      setData(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleTabChange = (nextTab) => {
    setTab(nextTab);
    if (nextTab === 'balances' || nextTab === 'group') {
      load();
    }
  };

  const handleAddExpense = async (payload) => {
    setError('');
    const result = await createExpense(payload);
    setData((prev) => {
      if (!prev) return result.summary;
      return {
        ...prev,
        expenses: [result.expense, ...prev.expenses],
      };
    });
  };

  const handleDeleteExpense = async (id) => {
    setError('');
    try {
      const result = await removeExpense(id);
      setData(result.summary);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSettle = async (transfer) => {
    const key = `${transfer.from}->${transfer.to}`;
    setError('');
    setSettlingKey(key);
    try {
      const result = await settleTransfer(transfer);
      setData(result.summary);
      setSettlingKey(null);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleInvite = async ({ email, name }) => {
    setError('');
    const result = await sendInvite({ email, name });
    setData(result.summary);
  };

  const handleAcceptInvite = async (id) => {
    setError('');
    try {
      const result = await acceptInvite(id);
      setData(result.summary);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleReset = async () => {
    setError('');
    try {
      const result = await resetDemoData();
      setData(result.summary);
    } catch (err) {
      setError(err.message);
    }
  };

  const me = data?.members?.find((m) => m.email === user.email) || {
    email: user.email,
    name: user.name,
    role: 'member',
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]}>
      <View style={[styles.shell, { backgroundColor: theme.bg }]}>
        <View style={[styles.header, { backgroundColor: theme.surface, borderBottomColor: theme.border }]}>
          <View style={styles.headerText}>
            <Text style={[styles.title, { color: theme.ink }]}>
              {data?.group?.name || 'SplitTab'}
            </Text>
            <Text style={[styles.subtitle, { color: theme.muted }]}>
              Signed in as {me.name} · Split equally among all members
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={load}
            style={[styles.refreshBtn, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }]}
          >
            <Text style={[styles.refreshText, { color: theme.ink }]}>Refresh</Text>
          </Pressable>
        </View>

        {error ? (
          <View
            accessibilityRole="alert"
            style={[styles.banner, { backgroundColor: theme.dangerSoft, borderColor: theme.danger }]}
          >
            <Text style={[styles.bannerText, { color: theme.danger }]}>{error}</Text>
          </View>
        ) : null}

        <View style={styles.content}>
          {loading || !data ? (
            <View style={styles.center}>
              <ActivityIndicator color={theme.accent} size="large" />
              <Text style={[styles.loadingText, { color: theme.muted }]}>Loading expenses…</Text>
            </View>
          ) : tab === 'expenses' ? (
            <ExpensesTab
              data={data}
              me={me}
              theme={theme}
              onAddExpense={handleAddExpense}
              onDeleteExpense={handleDeleteExpense}
            />
          ) : tab === 'balances' ? (
            <BalancesTab
              data={data}
              me={me}
              theme={theme}
              settlingKey={settlingKey}
              onSettle={handleSettle}
            />
          ) : (
            <GroupTab
              data={data}
              me={me}
              dark={dark}
              theme={theme}
              onToggleDark={setDark}
              onInvite={handleInvite}
              onAcceptInvite={handleAcceptInvite}
              onReset={handleReset}
            />
          )}
        </View>

        <TabBar tab={tab} theme={theme} onSelect={handleTabChange} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
  },
  shell: {
    flex: 1,
    width: '100%',
    maxWidth: 480,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  headerText: {
    flex: 1,
    marginRight: 4,
  },
  title: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 12,
    marginTop: 2,
  },
  refreshBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  refreshText: {
    fontSize: 12,
    fontWeight: '600',
  },
  banner: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  bannerText: {
    fontSize: 13,
    fontWeight: '500',
  },
  content: {
    flex: 1,
    position: 'relative',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  loadingText: {
    fontSize: 14,
  },
});
