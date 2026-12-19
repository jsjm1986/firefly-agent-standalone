/**
 * AntD 主题 token（沿用旧系统运行时色值）——App 与平台运营控制台共享，
 * 两处包装各自独立但视觉令牌必须同源。
 */
export const theme = {
  token: {
    colorPrimary: '#165DFF',
    colorInfo: '#315f91',
    colorSuccess: '#33704e',
    colorWarning: '#96621c',
    colorError: '#a64436',
    colorText: '#0F172A',
    colorTextSecondary: '#3d434c',
    colorBorder: '#E5E7EB',
    colorBorderSecondary: '#F1F5F9',
    colorBgLayout: '#F6F8FB',
    colorBgContainer: '#FFFFFF',
    borderRadius: 6,
    fontFamily: 'var(--firefly-font)',
    fontSize: 14,
    controlHeight: 34,
  },
  components: {
    Layout: {
      headerBg: '#FFFFFF',
      siderBg: '#22262e',
    },
    Table: {
      headerBg: '#F6F8FB',
      rowHoverBg: '#EFF4FF',
      borderColor: '#F1F5F9',
    },
    Tabs: {
      itemSelectedColor: '#165DFF',
      inkBarColor: '#165DFF',
    },
    Button: {
      borderRadius: 6,
    },
    Input: {
      borderRadius: 6,
    },
    Card: {
      borderRadius: 6,
    },
  },
} as const;
