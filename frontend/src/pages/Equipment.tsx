import React from 'react'
import { Row } from '../api'
import { TablesPage } from '../components/Quick'
import { fmtNum, State } from '../components/ui'
import { ValueView } from '../components/Value'
import { GearPic } from '../components/gear/Gear'
import GearGallery from '../components/gear/GearGallery'

const pdText = (v: any) => <span className="small">{v.productName} <span className="muted mono">{v.productNumber} {v.productRevision}</span>{v.serialNumber && <div className="faint mono">SN {v.serialNumber}</div>}</span>
// product data with a small picture of the unit; cls (the MO class, or an HwItem's hwType) helps when the product
// name alone does not tell the kind, e.g. SFPs. No product name or number: no picture either.
const pd = (cls: string | ((row: Row) => string)) => (v: any, row: Row) => !v ? '—'
  : !v.productName && !v.productNumber ? pdText(v)
  : <span className="gear-cell"><GearPic name={v.productName} number={v.productNumber} cls={typeof cls === 'function' ? cls(row) : cls} />{pdText(v)}</span>

const ql = (v: any) => v ? (v.qualityLevelValueOptionI || v.qualityLevelValueOptionII || v.qualityLevelValueOptionIII || <ValueView value={v} compact />) : '—'

export default function Equipment() {
  return (
    <TablesPage title="Equipment & synchronization" sub="Hardware units, radio interfaces, clock synchronization, climate and power" tabs={[
      { id: 'hw', label: 'Hardware units', extra: <GearGallery />, tables: [
        { cls: 'FieldReplaceableUnit', title: 'Field replaceable units', lock: true, actions: ['restartUnit'], cols: [
          { attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus', label: 'Availability' },
          { attr: 'productData', label: 'Product', render: pd('FieldReplaceableUnit') }, { attr: 'operationalIndicator', label: 'Op LED' }, { attr: 'faultIndicator', label: 'Fault LED' }, { attr: 'maintenanceIndicator', label: 'Maint LED' }, { attr: 'userLabel' },
        ] },
        { cls: 'HwItem', title: 'Hardware inventory', cols: [
          { attr: 'hwName', label: 'Name' }, { attr: 'hwType', label: 'Type' }, { attr: 'hwModel', label: 'Model' }, { attr: 'productData', label: 'Product', render: pd((r) => r.attributes.hwType) }, { attr: 'serialNumber', label: 'Serial' }, { attr: 'dateOfManufacture', label: 'Manufactured' },
        ] },
      ] },
      { id: 'ri', label: 'Radio interfaces', tables: [
        { cls: 'RiLink', title: 'RI links (CPRI)', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }, { attr: 'riPortRef1', label: 'Port 1' }, { attr: 'riPortRef2', label: 'Port 2' }, { attr: 'linkRate', label: 'Rate', num: true }, { attr: 'transportType' }] },
        { cls: 'RiPort', title: 'RI ports', lock: true, cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }, { attr: 'transmissionStandard' }, { attr: 'sfpModuleRef', label: 'SFP' }, { attr: 'reservedBy', label: 'Used by' }] },
        { cls: 'SfpModule', title: 'SFP modules', lock: true, cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'productData', label: 'Product', render: pd('SfpModule') }] },
        { cls: 'Transceiver', title: 'Transceivers', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'dlFrequencyRanges', label: 'DL ranges' }, { attr: 'ulFrequencyRanges', label: 'UL ranges' }, { attr: 'totalTilt', num: true }] },
      ] },
      { id: 'sync', label: 'Synchronization', tables: [
        { cls: 'RadioEquipmentClock', title: 'Radio equipment clock', cols: [{ attr: 'radioClockState', label: 'Clock state', render: (v) => <State v={v} /> }, { attr: 'clockOperQuality', label: 'Quality' }, { attr: 'clockSettledQuality', label: 'Settled quality' }, { attr: 'currentRadioClockReference', label: 'Current reference' }, { attr: 'timeSyncAssistanceState', label: 'Time assist' }, { attr: 'selectionProcessMode' }, { attr: 'minQualityLevel', render: ql }] },
        { cls: 'RadioEquipmentClockReference', title: 'Clock references', lock: true, cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'referenceStatus', label: 'Status' }, { attr: 'syncRefType', label: 'Type' }, { attr: 'priority', num: true }, { attr: 'operQualityLevel', label: 'QL', render: ql }, { attr: 'encapsulation', label: 'Source' }] },
        { cls: 'GnssInfo', title: 'GNSS receiver', actions: true, cols: [{ attr: 'gnssReceiverStatus', label: 'Status', render: (v) => <ValueView value={v} compact /> }, { attr: 'noOfSatellitesInUse', label: 'Sats used', num: true }, { attr: 'noOfSatellitesInView', label: 'Sats in view', num: true }, { attr: 'latitude', num: true }, { attr: 'longitude', num: true }, { attr: 'altitude', num: true }] },
        { cls: 'FrequencySyncIO', title: 'Frequency sync I/O', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'adminPortDirection' }, { attr: 'operPortMode' }, { attr: 'encapsulation' }] },
        { cls: 'TimeSyncIO', title: 'Time sync I/O', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'timeSyncIOStatus', label: 'Status', render: (v) => <ValueView value={v} compact /> }, { attr: 'encapsulation' }, { attr: 'compensationDelay', num: true }] },
        { cls: 'Ntp', title: 'NTP', cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }] },
      ] },
      { id: 'climate', label: 'Climate & power', tables: [
        { cls: 'Climate', title: 'Climate', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'cabinetTemperature', label: 'Cabinet °C', num: true, render: (v) => fmtNum(v, 1) }, { attr: 'climateControlMode', label: 'Mode' }, { attr: 'fanSpeedSupervision' }] },
        { cls: 'EnergyMeter', title: 'Energy meters', actions: true, cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'energyMeterEnabled', label: 'Enabled' }, { attr: 'unitPowerConsumption', label: 'Power W', num: true }, { attr: 'inputVoltage', label: 'In V', num: true }, { attr: 'inputCurrent', label: 'In A', num: true }, { attr: 'outputPower', label: 'Out W', num: true }, { attr: 'powerLoad', label: 'Load %', num: true }] },
        { cls: 'PowerSupply', title: 'Power supplies', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }] },
        { cls: 'Fan', title: 'Fans', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }] },
      ] },
    ]} />
  )
}
