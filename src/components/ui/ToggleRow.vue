<script setup lang="ts">
import { useId } from 'vue'

const props = withDefaults(defineProps<{
  label: string
  help?: string
  ariaLabel?: string
  disabled?: boolean
}>(), {
  disabled: false,
})

const model = defineModel<boolean>({ required: true })
const uid = useId()
const labelId = `toggle-${uid}-label`
const helpId = `toggle-${uid}-help`
</script>

<template>
  <label class="toggle-row" :class="{ disabled }">
    <span class="copy">
      <span :id="labelId" class="label">{{ label }}</span>
      <span v-if="help" :id="helpId" class="help">{{ help }}</span>
    </span>
    <span class="switch">
      <input
        v-model="model"
        type="checkbox"
        role="switch"
        :aria-label="ariaLabel"
        :aria-labelledby="ariaLabel ? undefined : labelId"
        :disabled="disabled"
        :aria-describedby="props.help ? helpId : undefined"
      />
      <span class="track"><span class="thumb" /></span>
    </span>
  </label>
</template>

<style scoped>
.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--organic-space-3, var(--space-3));
  padding: var(--organic-space-1, var(--space-1)) 0;
  cursor: pointer;
}

.toggle-row.disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--space-0-5);
}

.label {
  color: var(--text-primary);
  font-size: var(--font-sm);
  font-weight: var(--weight-medium);
}

.help {
  color: var(--text-muted);
  font-size: var(--font-xs);
  line-height: 1.5;
}

.switch {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}

.switch input {
  position: absolute;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: inherit;
}

.track {
  display: inline-flex;
  align-items: center;
  width: 46px;
  height: 28px;
  padding: 3px;
  border: 0;
  border-radius: var(--radius-pill);
  background: var(--toggle-off, var(--surface-raised));
  transition: background var(--transition-fast), border-color var(--transition-fast);
}

.thumb {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-pill);
  background: var(--surface-raised);
  box-shadow: var(--toggle-thumb-shadow, none);
  transition: transform var(--transition-fast), background var(--transition-fast);
}

.switch input:checked + .track {
  border-color: var(--accent);
  background: var(--accent);
}

.switch input:checked + .track .thumb {
  transform: translateX(18px);
  background: var(--accent-bright);
}

/* 原生 input 是 opacity: 0，焦點環要畫在可見的兄弟元素上。 */
.switch input:focus-visible + .track {
  outline: var(--focus-ring-width) solid var(--focus-ring-color);
  outline-offset: var(--focus-ring-offset);
}
</style>
