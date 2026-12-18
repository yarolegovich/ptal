import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { formatMoney } from '../theme.js';

const CATEGORIES = ['Food', 'Transport', 'Stay', 'General'];

export default function ExpensesTab({ data, me, theme, onAddExpense, onDeleteExpense }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState('Food');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const memberCount = data.members.length || 1;
  const previewShare = amount ? formatMoney(Number(amount) / memberCount) : null;

  const submit = async () => {
    setFormError('');
    setSaving(true);
    try {
      await onAddExpense({ title, amount: Number(amount), category });
      setTitle('');
      setAmount('');
      setCategory('Food');
      setOpen(false);
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={[styles.summaryCard, { backgroundColor: theme.accent }]}>
          <Text style={[styles.summaryLabel, { color: theme.accentInk }]}>Total spent</Text>
          <Text style={[styles.summaryTotal, { color: theme.accentInk }]}>
            {formatMoney(data.total)}
          </Text>
          <Text style={[styles.summarySub, { color: theme.accentInk }]}>
            {formatMoney(data.perPerson)} per person · {memberCount} members · USD
          </Text>
        </View>

        <Text style={[styles.sectionTitle, { color: theme.muted }]}>
          RECENT EXPENSES ({data.expenses.length})
        </Text>

        {data.expenses.length === 0 ? (
          <View style={[styles.empty, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <Text style={[styles.emptyText, { color: theme.muted }]}>
              No expenses yet. Tap + Add to log the first one.
            </Text>
          </View>
        ) : (
          data.expenses.map((expense) => {
            const canDelete = expense.paidBy === me.email || me.role === 'admin';
            return (
              <View
                key={expense.id}
                style={[styles.row, { backgroundColor: theme.surface, borderColor: theme.border }]}
              >
                <View style={styles.rowMain}>
                  <Text style={[styles.rowTitle, { color: theme.ink }]} numberOfLines={1}>
                    {expense.title}
                  </Text>
                  <Text style={[styles.rowMeta, { color: theme.muted }]}>
                    Paid by {expense.paidByName} · {expense.category}
                  </Text>
                </View>
                <Text style={[styles.rowAmount, { color: theme.ink }]}>
                  {formatMoney(expense.amount)}
                </Text>
                {canDelete ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Delete ${expense.title}`}
                    onPress={() => onDeleteExpense(expense.id)}
                    style={[styles.deleteBtn, { backgroundColor: theme.surfaceAlt }]}
                  >
                    <Text style={[styles.deleteText, { color: theme.muted }]}>×</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>

      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen(true)}
        style={[styles.fab, { backgroundColor: theme.accent }]}
      >
        <Text style={[styles.fabText, { color: theme.accentInk }]}>+ Add</Text>
      </Pressable>

      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <View style={[styles.modal, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <Text style={[styles.modalTitle, { color: theme.ink }]}>New expense</Text>

            {formError ? (
              <Text accessibilityRole="alert" style={[styles.formError, { color: theme.danger }]}>
                {formError}
              </Text>
            ) : null}

            <Text style={[styles.label, { color: theme.muted }]}>Description</Text>
            <TextInput
              placeholder="e.g. Sunset ferry tickets"
              placeholderTextColor={theme.muted}
              value={title}
              onChangeText={setTitle}
              style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.bg }]}
            />

            <Text style={[styles.label, { color: theme.muted }]}>Amount (USD)</Text>
            <TextInput
              placeholder="0.00"
              placeholderTextColor={theme.muted}
              keyboardType="decimal-pad"
              value={amount}
              onChangeText={setAmount}
              style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.bg }]}
            />

            {previewShare ? (
              <Text style={[styles.preview, { color: theme.muted }]}>
                Split equally: {previewShare} each
              </Text>
            ) : null}

            <Text style={[styles.label, { color: theme.muted }]}>Category</Text>
            <View style={styles.chips}>
              {CATEGORIES.map((cat) => {
                const selected = category === cat;
                return (
                  <Pressable
                    key={cat}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => setCategory(cat)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? theme.accentSoft : theme.surfaceAlt,
                        borderColor: selected ? theme.accent : theme.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: selected ? theme.accent : theme.ink }]}>
                      {cat}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.modalActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setFormError('');
                  setOpen(false);
                }}
                style={[styles.btnSecondary, { borderColor: theme.border }]}
              >
                <Text style={[styles.btnSecondaryText, { color: theme.ink }]}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={submit}
                style={[styles.btnPrimary, { backgroundColor: theme.accent, opacity: saving ? 0.6 : 1 }]}
              >
                <Text style={[styles.btnPrimaryText, { color: theme.accentInk }]}>
                  {saving ? 'Saving…' : 'Save expense'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    padding: 16,
    paddingBottom: 24,
    gap: 10,
  },
  summaryCard: {
    borderRadius: 16,
    padding: 18,
    marginBottom: 8,
  },
  summaryLabel: {
    fontSize: 13,
    fontWeight: '600',
    opacity: 0.9,
  },
  summaryTotal: {
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: -0.8,
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  summarySub: {
    fontSize: 13,
    marginTop: 6,
    opacity: 0.9,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginTop: 4,
    marginBottom: 2,
  },
  empty: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  rowAmount: {
    fontSize: 15,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  deleteBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteText: {
    fontSize: 16,
    lineHeight: 18,
    fontWeight: '600',
  },
  fab: {
    position: 'absolute',
    right: 16,
    bottom: 14,
    paddingHorizontal: 20,
    paddingVertical: 13,
    borderRadius: 999,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
  },
  fabText: {
    fontSize: 15,
    fontWeight: '700',
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modal: {
    width: '100%',
    maxWidth: 400,
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 12,
  },
  formError: {
    fontSize: 13,
    marginBottom: 10,
    fontWeight: '500',
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 10,
    marginBottom: 4,
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  preview: {
    fontSize: 12,
    marginTop: 4,
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '600',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 20,
  },
  btnSecondary: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  btnSecondaryText: {
    fontSize: 14,
    fontWeight: '600',
  },
  btnPrimary: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
  },
  btnPrimaryText: {
    fontSize: 14,
    fontWeight: '700',
  },
});
