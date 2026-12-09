import { useMemo } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { Card, CardHeader, CardBody } from '../../components/ui';
import { qty, count } from '../../lib/format';

interface JobWorkChartsProps {
  data: {
    monthlyTrends?: { month: string; outward_qty: number; received_qty: number; outward_count: number }[];
    statusDistribution?: { status: string; count: number }[];
    topVendors?: { vendor_name: string; total_jobs: number; total_weight_kg: number }[];
    processBreakdown?: { process_name: string; count: number; total_weight_kg: number }[];
    conversionPerformance?: { name: string; outward_qty: number; received_qty: number; burning_loss: number }[];
    gatePassStatus?: { status: string; count: number }[];
  } | null;
  loading?: boolean;
}

const PIE_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4'];

export function JobWorkCharts({ data, loading }: JobWorkChartsProps) {
  const monthly = useMemo(() => {
    const list = Array.isArray(data?.monthlyTrends) ? data.monthlyTrends : [];
    return list.map((m: any) => ({
      ...m,
      name: m.month || 'Month',
      Outward: Number(m.outward_qty || 0),
      Received: Number(m.received_qty || m.inward_qty || 0),
    }));
  }, [data?.monthlyTrends]);

  const statusData = useMemo(() => {
    if (Array.isArray(data?.statusDistribution)) {
      return data.statusDistribution.map((s: any) => ({
        name: s.status,
        value: Number(s.count || 0),
      }));
    }
    const sb = (data as any)?.statusBreakdown;
    if (sb && typeof sb === 'object') {
      return [
        { name: 'Open', value: Number(sb.open || 0) },
        { name: 'Partial', value: Number(sb.partial || 0) },
        { name: 'Completed', value: Number(sb.completed || 0) },
      ].filter((x) => x.value > 0);
    }
    return [];
  }, [data]);

  const vendors = useMemo(() => {
    const list = Array.isArray(data?.topVendors)
      ? data.topVendors
      : Array.isArray((data as any)?.vendorWise)
        ? (data as any).vendorWise
        : [];
    return list.slice(0, 7).map((v: any) => ({
      name: (v.vendor_name || 'Unknown').slice(0, 16),
      fullName: v.vendor_name,
      Jobs: Number(v.total_jobs || v.total_orders || 0),
      WeightKg: Number(v.total_weight_kg || v.outward_qty || 0),
    }));
  }, [data]);

  const processes = useMemo(() => {
    const list = Array.isArray(data?.processBreakdown)
      ? data.processBreakdown
      : Array.isArray((data as any)?.processWise)
        ? (data as any).processWise
        : [];
    return list.slice(0, 6).map((p: any) => ({
      name: (p.process_name || 'General').slice(0, 16),
      fullName: p.process_name,
      Jobs: Number(p.count || p.total_items || 0),
      WeightKg: Number(p.total_weight_kg || p.total_weight || 0),
    }));
  }, [data]);

  const conversion = useMemo(() => {
    if (Array.isArray(data?.conversionPerformance)) {
      return data.conversionPerformance.map((c: any) => ({
        name: c.name || 'Moulding',
        Outward: Number(c.outward_qty || 0),
        Received: Number(c.received_qty || 0),
        ScrapLoss: Number(c.burning_loss || 0),
      }));
    }
    const cp = (data as any)?.conversionPerformance;
    if (cp && typeof cp === 'object') {
      return [
        {
          name: 'Conversion Process',
          Outward: Number(cp.totalOutwardKg || 0),
          Received: Number(cp.totalReceivedKg || 0),
          ScrapLoss: Number(cp.burningLossKg || 0),
        },
      ];
    }
    return [];
  }, [data]);

  const gatePass = useMemo(() => {
    if (Array.isArray(data?.gatePassStatus)) {
      return data.gatePassStatus.map((g: any) => ({
        name: g.status,
        Count: Number(g.count || 0),
      }));
    }
    const gp = (data as any)?.gatePassStatus;
    if (gp && typeof gp === 'object') {
      return [
        { name: 'Open Passes', Count: Number(gp.open || 0) },
        { name: 'Closed Passes', Count: Number(gp.closed || 0) },
        { name: 'Overdue (>15d)', Count: Number(gp.overdue || 0) },
      ].filter((x) => x.Count > 0);
    }
    return [];
  }, [data]);

  if (loading) {
    return (
      <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-3)' }}>
        Loading charts and trends...
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))', gap: 16 }}>
      {/* 1. Monthly Trends (Outward vs Inward) */}
      <Card>
        <CardHeader
          title="Monthly Job Work Trends"
          subtitle="Outward dispatched vs inward received material (last 12 months)"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={monthly} margin={{ top: 10, right: 20, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(val: any) => [`${qty(Number(val))} units`, '']}
                  contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line type="monotone" dataKey="Outward" stroke="#3b82f6" strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} />
                <Line type="monotone" dataKey="Received" stroke="#10b981" strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </CardBody>
      </Card>

      {/* 2. Job Work Status Breakdown */}
      <Card>
        <CardHeader
          title="Job Work Status Distribution"
          subtitle="Open, Partial, and Completed orders across all workflows"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {statusData.length === 0 ? (
              <span style={{ fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>No status data recorded</span>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={statusData}
                    cx="50%"
                    cy="50%"
                    innerRadius={55}
                    outerRadius={85}
                    paddingAngle={3}
                    dataKey="value"
                    label={({ name, percent }) => `${name} (${(percent * 100).toFixed(0)}%)`}
                    labelLine={false}
                  >
                    {statusData.map((_, index) => (
                      <Cell key={`cell-${index}`} fill={PIE_COLORS[index % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip
                    formatter={(val: any) => [count(Number(val)), 'Orders']}
                    contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
        </CardBody>
      </Card>

      {/* 3. Top Processors & Vendors */}
      <Card>
        <CardHeader
          title="Top Subcontractors & Processors"
          subtitle="Weight (Kg) allocated by external vendor"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={vendors} margin={{ top: 10, right: 20, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(val: any) => [`${qty(Number(val))} Kg`, 'Total Material']}
                  labelFormatter={(name, payload) => payload?.[0]?.payload?.fullName || name}
                  contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                />
                <Bar dataKey="WeightKg" fill="#6366f1" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardBody>
      </Card>

      {/* 4. Outsourced Process Distribution */}
      <Card>
        <CardHeader
          title="Outsourced Process Breakdown"
          subtitle="Orders distributed by process (GI, CR, Plating, Turning, Powder Coating)"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={processes} margin={{ top: 10, right: 20, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(val: any) => [count(Number(val)), 'Total Jobs']}
                  labelFormatter={(name, payload) => payload?.[0]?.payload?.fullName || name}
                  contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                />
                <Bar dataKey="Jobs" fill="#ec4899" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardBody>
      </Card>

      {/* 5. Conversion Performance & Scrap Yield */}
      <Card>
        <CardHeader
          title="Conversion & Moulding Yield"
          subtitle="Raw material sent vs Finished goods received vs Burning loss"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={conversion} margin={{ top: 10, right: 20, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(val: any) => [`${qty(Number(val))} Kg`, '']}
                  contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="Outward" fill="#3b82f6" radius={[4, 4, 0, 0]} />
                <Bar dataKey="Received" fill="#10b981" radius={[4, 4, 0, 0]} />
                <Bar dataKey="ScrapLoss" fill="#f59e0b" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardBody>
      </Card>

      {/* 6. Returnable Gate Pass Status */}
      <Card>
        <CardHeader
          title="Returnable Gate Pass Status"
          subtitle="Active open passes outside vs fully returned & closed passes"
        />
        <CardBody>
          <div style={{ height: 260, width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={gatePass} margin={{ top: 10, right: 20, left: 0, bottom: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip
                  formatter={(val: any) => [count(Number(val)), 'Gate Passes']}
                  contentStyle={{ background: 'var(--surface-overlay)', borderColor: 'var(--border-subtle)', borderRadius: 6, fontSize: 12 }}
                />
                <Bar dataKey="Count" fill="#06b6d4" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
