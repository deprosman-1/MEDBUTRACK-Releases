// AUTO-GENERATED from Android phone source by scripts/sync_phone_to_pwa.py
window.MEDBUTRACK_PHONE_BLUEPRINT = {
  "appName": "MEDBUTRACK",
  "versionCode": 14,
  "versionName": "1.9.4",
  "pwaBuild": "1.9.4.14.r69.75ee536",
  "updatedAt": "2027-01-02T17:56:28Z",
  "rowCapacity": 500,
  "annualCapacity": 25000,
  "hospital": {
    "id": "default-hospital",
    "name": "MEDBURY MEDICAL SERVICES",
    "address": "Out-Patient Services Directorate"
  },
  "departments": [
    {
      "id": "dept-pharmacy",
      "hospitalId": "default-hospital",
      "name": "PHARMACY",
      "code": "PHARMACY",
      "isRecordsDept": false,
      "isPharmacyDept": true
    },
    {
      "id": "dept-lab",
      "hospitalId": "default-hospital",
      "name": "LABORATORY",
      "code": "LABORATORY",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-theater",
      "hospitalId": "default-hospital",
      "name": "THEATER",
      "code": "THEATER",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-radiology",
      "hospitalId": "default-hospital",
      "name": "RADIOLOGY",
      "code": "RADIOLOGY",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-gopd",
      "hospitalId": "default-hospital",
      "name": "GOPD",
      "code": "GOPD",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-records",
      "hospitalId": "default-hospital",
      "name": "HOSPITAL RECORDS",
      "code": "HOSPITAL_RECORDS",
      "isRecordsDept": true,
      "isPharmacyDept": false
    },
    {
      "id": "dept-ae",
      "hospitalId": "default-hospital",
      "name": "ACCIDENT & EMERGENCY",
      "code": "ACCIDENT_EMERGENCY",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-icu",
      "hospitalId": "default-hospital",
      "name": "ICU (INTENSIVE CARE UNIT)",
      "code": "ICU_INTENSIVE_CARE_UNIT",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-maternity",
      "hospitalId": "default-hospital",
      "name": "MATERNITY",
      "code": "MATERNITY",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-paediatrics",
      "hospitalId": "default-hospital",
      "name": "PAEDIATRICS",
      "code": "PAEDIATRICS",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-male-ward",
      "hospitalId": "default-hospital",
      "name": "MALE WARD",
      "code": "MALE_WARD",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-female-ward",
      "hospitalId": "default-hospital",
      "name": "FEMALE WARD",
      "code": "FEMALE_WARD",
      "isRecordsDept": false,
      "isPharmacyDept": false
    },
    {
      "id": "dept-special-ward",
      "hospitalId": "default-hospital",
      "name": "SPECIAL WARD",
      "code": "SPECIAL_WARD",
      "isRecordsDept": false,
      "isPharmacyDept": false
    }
  ],
  "navigation": {
    "labels": {},
    "availableTabs": {
      "ADMIN": [
        "ACTIONS",
        "DEPARTMENT_PAGE",
        "ADMIN_DASHBOARD",
        "STAFF_ACCOUNTS",
        "CHAT",
        "APP_INSTALL_SHARE"
      ],
      "DEPARTMENT": [
        "ACTIONS",
        "DEPARTMENT_PAGE",
        "CHAT",
        "APP_INSTALL_SHARE"
      ],
      "PATIENT": [
        "ACTIONS",
        "PATIENT_HISTORY",
        "APP_INSTALL_SHARE"
      ]
    },
    "navBarTabs": {
      "ADMIN": [
        "ACTIONS",
        "DEPARTMENT_PAGE",
        "ADMIN_DASHBOARD",
        "MY_ACCOUNT",
        "STAFF_ACCOUNTS",
        "CHAT",
        "APP_INSTALL_SHARE"
      ],
      "DEPARTMENT": [
        "ACTIONS",
        "DEPARTMENT_PAGE",
        "CHAT",
        "MY_ACCOUNT",
        "ADMIN_LOGIN",
        "APP_INSTALL_SHARE"
      ],
      "PATIENT": [
        "ACTIONS",
        "PATIENT_HISTORY",
        "MY_ACCOUNT",
        "ADMIN_LOGIN",
        "APP_INSTALL_SHARE"
      ]
    }
  }
};
