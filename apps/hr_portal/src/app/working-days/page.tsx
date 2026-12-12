"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button, Checkbox, DatePicker, Form, Input, Modal, Popconfirm, Radio, Select, Space, Tag, TimePicker, Typography, message,
} from "antd";
import { DeleteOutlined, EditOutlined, PlusOutlined } from "@ant-design/icons";
import dayjs, { Dayjs } from "dayjs";
import { ResponsiveTable } from "@/components/ui/ResponsiveTable";
import { apiFetch } from "@/lib/api";
import { getTokenEmail, isSuperAdmin } from "@/lib/auth";

const { Title, Text } = Typography;

interface WorkingDay {
  id: number;
  reason: string;
  dates: string[];
  scope: "department" | "weeklyOff";
  allDepartments: boolean;
  departments: string[];
  weeklyOffGroups: string[];
  timingMode: "custom" | "saturday" | "weekday";
  customTiming?: string | null;
  createdBy?: string | null;
}

interface Options {
  departments: Array<{ value: string; count: number }>;
  weeklyOffGroups: Array<{ value: string; count: number }>;
}

const TIMING_LABEL: Record<WorkingDay["timingMode"], string> = {
  custom: "Custom",
  saturday: "Their Saturday timing",
  weekday: "Their weekday timing",
};

function describeWho(row: WorkingDay): string {
  if (row.scope === "weeklyOff") return `Weekly off: ${row.weeklyOffGroups.join("; ")}`;
  return row.allDepartments ? "All departments" : row.departments.join(", ");
}

export default function WorkingDaysPage() {
  const [rows, setRows] = useState<WorkingDay[]>([]);
  const [options, setOptions] = useState<Options>({ departments: [], weeklyOffGroups: [] });
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [editing, setEditing] = useState<WorkingDay | null>(null);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [matched, setMatched] = useState<number | null>(null);
  const [form] = Form.useForm();
  const [messageApi, contextHolder] = message.useMessage();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRows(await apiFetch<WorkingDay[]>("/api/admin/working-days"));
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Could not load working days.");
    } finally {
      setLoading(false);
    }
  }, [messageApi]);

  // Superadmin only. The API enforces this too; this keeps the page from loading for anyone else.
  useEffect(() => {
    setAllowed(isSuperAdmin(getTokenEmail()));
  }, []);

  useEffect(() => {
    if (!allowed) return;
    void load();
    apiFetch<Options>("/api/admin/working-days/options")
      .then(setOptions)
      .catch(() => messageApi.error("Could not load departments."));
  }, [allowed, load, messageApi]);

  const scope = Form.useWatch("scope", form) as WorkingDay["scope"] | undefined;
  const allDepartments = Form.useWatch("allDepartments", form) as boolean | undefined;
  const departments = Form.useWatch("departments", form) as string[] | undefined;
  const weeklyOffGroups = Form.useWatch("weeklyOffGroups", form) as string[] | undefined;
  const timingMode = Form.useWatch("timingMode", form) as WorkingDay["timingMode"] | undefined;

  // How many employees the current selection matches.
  useEffect(() => {
    if (!open) return;
    const ready = scope === "weeklyOff" ? !!weeklyOffGroups?.length : allDepartments || !!departments?.length;
    if (!ready) {
      setMatched(null);
      return;
    }
    const handle = setTimeout(() => {
      apiFetch<{ matched: number }>("/api/admin/working-days/preview", {
        method: "POST",
        body: JSON.stringify({ scope, allDepartments: !!allDepartments, departments, weeklyOffGroups }),
      })
        .then((r) => setMatched(r.matched))
        .catch(() => setMatched(null));
    }, 300);
    return () => clearTimeout(handle);
  }, [open, scope, allDepartments, departments, weeklyOffGroups]);

  const openEdit = (row: WorkingDay) => {
    setEditing(row);
    form.resetFields();
    const [start, end] = (row.customTiming ?? "").split(" - ");
    form.setFieldsValue({
      reason: row.reason,
      scope: row.scope,
      allDepartments: row.allDepartments,
      departments: row.departments,
      weeklyOffGroups: row.weeklyOffGroups,
      dates: row.dates.map((d) => dayjs(d)),
      timingMode: row.timingMode,
      customRange: row.timingMode === "custom" && start && end
        ? [dayjs(`2000-01-01 ${start}`), dayjs(`2000-01-01 ${end}`)]
        : undefined,
    });
    setMatched(null);
    setOpen(true);
  };

  const openAdd = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({ scope: "department", allDepartments: false, timingMode: "weekday" });
    setMatched(null);
    setOpen(true);
  };

  const handleFinish = async (values: any) => {
    const [start, end] = (values.customRange || []) as Dayjs[];
    const payload = {
      reason: values.reason,
      dates: (values.dates as Dayjs[]).map((d) => d.format("YYYY-MM-DD")),
      scope: values.scope,
      allDepartments: !!values.allDepartments,
      departments: values.departments || [],
      weeklyOffGroups: values.weeklyOffGroups || [],
      timingMode: values.timingMode,
      customStart: start?.format("HH:mm"),
      customEnd: end?.format("HH:mm"),
    };
    setSubmitting(true);
    try {
      await apiFetch(editing ? `/api/admin/working-days/${editing.id}` : "/api/admin/working-days", {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(payload),
      });
      messageApi.success(`Working day ${editing ? "updated" : "added"}.`);
      setOpen(false);
      void load();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id: number) => {
    try {
      await apiFetch(`/api/admin/working-days/${id}`, { method: "DELETE" });
      messageApi.success("Working day deleted.");
      void load();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Could not delete.");
    }
  };

  const columns = useMemo(
    () => [
      { title: "Reason", dataIndex: "reason", key: "reason" },
      {
        title: "Dates",
        key: "dates",
        render: (_: unknown, r: WorkingDay) => (
          <Space size={[4, 4]} wrap>
            {r.dates.map((d) => (
              <Tag key={d}>{dayjs(d).format("MMM D, YYYY - ddd")}</Tag>
            ))}
          </Space>
        ),
      },
      { title: "Who", key: "who", render: (_: unknown, r: WorkingDay) => describeWho(r) },
      {
        title: "Timing",
        key: "timing",
        render: (_: unknown, r: WorkingDay) =>
          r.timingMode === "custom" ? `Custom (${r.customTiming})` : TIMING_LABEL[r.timingMode],
      },
      {
        title: "Action",
        key: "action",
        render: (_: unknown, r: WorkingDay) => (
          <Space size="small">
          <Button type="text" icon={<EditOutlined />} onClick={() => openEdit(r)} aria-label="Edit" />
          <Popconfirm
            title="Delete this working day?"
            description="Saved timesheets stay. The day stops being compulsory."
            okText="Delete"
            okButtonProps={{ danger: true }}
            onConfirm={() => handleDelete(r.id)}
          >
            <Button type="text" danger icon={<DeleteOutlined />} aria-label="Delete" />
          </Popconfirm>
          </Space>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  if (allowed === null) return null;
  if (!allowed) {
    return (
      <div className="p-6 max-w-6xl mx-auto">
        <Title level={3}>Not available</Title>
        <Text type="secondary">Only the superadmin can manage working days.</Text>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl mx-auto">
      {contextHolder}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-2">
        <Title level={2} className="!mb-0">Working Days</Title>
        <Button type="primary" icon={<PlusOutlined />} onClick={openAdd}>
          Add Working Day
        </Button>
      </div>
      <Text type="secondary" className="block mb-6">
        Make weekly offs or public holidays working days for some employees, without changing the master sheet.
        Only employees who are off on the chosen date are affected, and timesheets are compulsory.
      </Text>

      <ResponsiveTable columns={columns} dataSource={rows} rowKey="id" loading={loading} bordered size="middle" scroll={{ x: 900 }} />

      <Modal
        title={editing ? "Edit Working Day" : "Add Working Day"}
        open={open}
        onOk={() => form.submit()}
        confirmLoading={submitting}
        okText="Save"
        onCancel={() => setOpen(false)}
        destroyOnHidden
        forceRender
        width={600}
      >
        <Form form={form} layout="vertical" onFinish={handleFinish}>
          <Form.Item name="reason" label="Reason" rules={[{ required: true, whitespace: true, message: "Enter a reason" }]}>
            <Input placeholder="e.g., Project deadline" maxLength={120} />
          </Form.Item>

          <Form.Item name="scope" label="Who must work?">
            <Radio.Group>
              <Radio value="department">By department</Radio>
              <Radio value="weeklyOff">By weekly off</Radio>
            </Radio.Group>
          </Form.Item>

          {scope === "weeklyOff" ? (
            <Form.Item name="weeklyOffGroups" label="Weekly off" rules={[{ required: true, message: "Select at least one" }]}>
              <Select
                mode="multiple"
                placeholder="e.g., Sun, 2nd Sat"
                options={options.weeklyOffGroups.map((o) => ({ value: o.value, label: `${o.value} (${o.count} employees)` }))}
              />
            </Form.Item>
          ) : (
            <>
              <Form.Item name="allDepartments" valuePropName="checked" className="!mb-2">
                <Checkbox>All departments</Checkbox>
              </Form.Item>
              {!allDepartments && (
                <Form.Item name="departments" label="Departments" rules={[{ required: true, message: "Select at least one department" }]}>
                  <Select
                    mode="multiple"
                    placeholder="Select departments"
                    options={options.departments.map((o) => ({ value: o.value, label: `${o.value} (${o.count})` }))}
                  />
                </Form.Item>
              )}
            </>
          )}

          {matched !== null && (
            <Text type="secondary" className="block mb-4">
              {matched} employee{matched === 1 ? "" : "s"} in this selection. Those who are off on the chosen dates will work; everyone else is unchanged.
            </Text>
          )}

          <Form.Item name="dates" label="Dates" rules={[{ required: true, message: "Select at least one date" }]}>
            <DatePicker multiple className="w-full" maxTagCount="responsive" format="MMM D, YYYY (ddd)" />
          </Form.Item>

          <Form.Item name="timingMode" label="Timing">
            <Radio.Group>
              <Space orientation="vertical">
                <Radio value="weekday">Their normal weekday timing</Radio>
                <Radio value="saturday">Their normal Saturday timing</Radio>
                <Radio value="custom">Custom timing</Radio>
              </Space>
            </Radio.Group>
          </Form.Item>

          {timingMode === "custom" && (
            <Form.Item
              name="customRange"
              label="Start and end time"
              rules={[{ required: true, message: "Select start and end time" }]}
            >
              <TimePicker.RangePicker format="HH:mm" minuteStep={5} className="w-full" />
            </Form.Item>
          )}
        </Form>
      </Modal>
    </div>
  );
}
