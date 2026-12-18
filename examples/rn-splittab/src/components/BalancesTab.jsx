import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatMoney } from '../theme.js';

export default function BalancesTab({ data, me, theme, settlingKey, onSettle }) {
  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      <Text style={[styles.sectionTitle, { color: theme.muted }]}>WHO OWES WHOM</Text>

      {data.transfers.length === 0 ? (
        <View style={[styles.empty, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <Text style={[styles.emptyTitle, { color: theme.ink }]}>All settled up</Text>
          <Text style={[styles.emptyText, { color: theme.muted }]}>
            Everyone has paid their share of {formatMoney(data.total)}.
          </Text>
        </View>
      ) : (
        data.transfers.map((transfer) => {
          const key = `${transfer.from}->${transfer.to}`;
          const busy = settlingKey === key;
          return (
            <View
              key={key}
              style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}
            >
              <View style={styles.cardMain}>
                <Text style={[styles.cardTitle, { color: theme.ink }]}>
                  {transfer.fromName} owes {transfer.toName}
                </Text>
                <Text style={[styles.cardAmount, { color: theme.accent }]}>
                  {formatMoney(transfer.amount)}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => onSettle(transfer)}
                style={[styles.settleBtn, { backgroundColor: theme.accent, opacity: busy ? 0.5 : 1 }]}
              >
                <Text style={[styles.settleText, { color: theme.accentInk }]}>
                  {busy ? 'Settling…' : 'Settle up'}
                </Text>
              </Pressable>
            </View>
          );
        })
      )}

      <Text style={[styles.sectionTitle, { color: theme.muted, marginTop: 18 }]}>
        MEMBER NET BALANCES
      </Text>

      {data.balances.map((b) => {
        const isMe = b.email === me.email;
        const color = b.net > 0.01 ? theme.positive : b.net < -0.01 ? theme.danger : theme.muted;
        const label = b.net > 0.01 ? `gets back ${formatMoney(b.net)}` : b.net < -0.01 ? `owes ${formatMoney(-b.net)}` : 'even';
        return (
          <View
            key={b.email}
            style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}
          >
            <Text style={[styles.rowName, { color: theme.ink }]}>
              {b.name}{isMe ? ' (you)' : ''}
            </Text>
            <Text style={[styles.rowNet, { color }]}>{label}</Text>
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    gap: 10,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginBottom: 2,
  },
  empty: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
    gap: 4,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  cardMain: {
    flex: 1,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  cardAmount: {
    fontSize: 18,
    fontWeight: '800',
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  settleBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
  },
  settleText: {
    fontSize: 13,
    fontWeight: '700',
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
  rowName: {
    fontSize: 14,
    fontWeight: '600',
  },
  rowNet: {
    fontSize: 14,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
});
